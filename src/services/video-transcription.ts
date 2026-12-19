/**
 * Transcription for videos whose captions can't be had: no caption track, or
 * YouTube refusing to serve it (bot checks, per-IP 429 throttling). A provider
 * that can watch YouTube videos (Gemini) writes a verbatim, timestamped
 * transcript from the audio; it is parsed into the same segments captions
 * produce, so the rest of the pipeline cannot tell the difference — except
 * through `source: 'gemini'`, which the note records.
 */

import { NO_SPEECH_MARKER } from '../ai/gemini';
import type { AIProvider, TranscriptResult, TranscriptSegment } from '../types';
import type { MemoryCacheService } from './cache/memory-cache';
import { logger } from './logger';
import type { TranscriptDiskCache } from './transcript-cache';
import { capTranscript } from './transcript-service';

/** Same lifetime as fetched captions. */
const TRANSCRIPTION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

/** Disk-cache "language" slot for transcriptions: `<videoId>.gemini-asr.json`, never a caption file. */
const DISK_CACHE_KEY = 'gemini-asr';

/** Length given to the last segment when the video's duration is unknown. */
const LAST_SEGMENT_FALLBACK_SECONDS = 5;

/** A timestamp a little past the end is rounding; far past it is invented. */
const END_TOLERANCE_SECONDS = 30;

/** `[MM:SS]`, `[H:MM:SS]`, `(MM:SS)`, bare `MM:SS`, optionally after a list bullet, then the text. */
const TIMESTAMPED_LINE = /^\s*(?:[-*•]\s*)?[[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\.\d+)?[\])]?\s*[-–—:]?\s*(.*)$/;

const OPENING_CODE_FENCE = /^\s*```/;

const cacheKey = (videoId: string): string => `transcription-${videoId}`;

/** Seconds in an `H:MM:SS` / `MM:SS` timestamp. */
function toSeconds(stamp: string): number {
    return stamp.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

/**
 * Parse `[MM:SS] text` lines into segments.
 *
 * - Lines before the first timestamp are dropped: that is preamble ("Here is the
 *   transcript:"), not speech.
 * - A line without a timestamp continues the segment above it.
 * - A timestamp that runs backwards, or lands well past the end of the video, is
 *   not trusted: its text is kept, attached to the previous segment.
 * - Each segment lasts until the next one starts; the last one until the end of
 *   the video when its duration is known.
 */
export function parseTimestampedTranscript(text: string, durationSeconds?: number): TranscriptSegment[] {
    const knownDuration = typeof durationSeconds === 'number' && durationSeconds > 0 ? durationSeconds : undefined;
    const segments: TranscriptSegment[] = [];

    for (const rawLine of text.split(/\r?\n/)) {
        if (OPENING_CODE_FENCE.test(rawLine) || !rawLine.trim()) continue;
        appendLine(segments, rawLine, knownDuration);
    }

    segments.forEach((segment, index) => {
        const end = segments[index + 1]?.start ?? knownDuration ?? segment.start + LAST_SEGMENT_FALLBACK_SECONDS;
        segment.duration = Math.max(0, end - segment.start);
    });
    return segments;
}

/** Start a new segment at a trusted timestamp, or continue the previous one. */
function appendLine(segments: TranscriptSegment[], rawLine: string, knownDuration?: number): void {
    const previous = segments.at(-1);
    const line = readLine(rawLine);
    if (line.start !== undefined && isPlausibleStart(line.start, previous, knownDuration)) {
        if (line.words) segments.push({ start: line.start, duration: 0, text: line.words });
    } else if (previous && line.words) {
        previous.text = `${previous.text} ${line.words}`;
    }
}

/** A line's timestamp (if it has one) and its words, with the timestamp removed. */
function readLine(rawLine: string): { start?: number; words: string } {
    const match = TIMESTAMPED_LINE.exec(rawLine);
    const [, stamp, words] = match ?? [];
    if (stamp === undefined) return { words: rawLine.trim() };
    return { start: toSeconds(stamp), words: (words ?? '').trim() };
}

/** Timestamps must move forward and stay within the video. */
function isPlausibleStart(start: number, previous: TranscriptSegment | undefined, knownDuration?: number): boolean {
    if (previous && start < previous.start) return false;
    return knownDuration === undefined || start <= knownDuration + END_TOLERANCE_SECONDS;
}

export interface VideoTranscriptionOptions {
    /** The provider able to transcribe video, looked up per call so key changes apply at once. */
    getTranscriber: () => AIProvider | undefined;
    cache?: MemoryCacheService;
    diskCache?: TranscriptDiskCache;
    /** Read per call: disk caching follows `persistTranscriptCache`, like captions. */
    persistToDisk?: () => boolean;
}

export class VideoTranscriptionService {
    constructor(private options: VideoTranscriptionOptions) {}

    /** True when a provider that can transcribe YouTube videos is configured. */
    isAvailable(): boolean {
        return typeof this.options.getTranscriber()?.transcribeVideo === 'function';
    }

    /**
     * Transcribe a video from its audio. Cached like captions (memory, plus disk
     * when enabled), so a retry or a second format never pays for it twice.
     * Throws an Error whose message says why, worded for the user.
     */
    async transcribe(
        videoId: string,
        options: { signal?: AbortSignal; durationSeconds?: number } = {},
    ): Promise<TranscriptResult> {
        const cached = await this.fromCache(videoId);
        if (cached) return cached;

        const provider = this.options.getTranscriber();
        if (!provider?.transcribeVideo) {
            throw new Error('No provider that can transcribe videos is configured — add a Gemini API key.');
        }

        // A canonical URL: never forward a start position or a playlist to the provider.
        const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
        const raw = await provider.transcribeVideo(videoUrl, { signal: options.signal });

        if (raw.text.trim() === NO_SPEECH_MARKER) {
            throw new Error(`${provider.name} found no speech in this video, so there is nothing to summarize.`);
        }
        const parsed = parseTimestampedTranscript(raw.text, options.durationSeconds);
        if (parsed.length === 0) {
            throw new Error(`${provider.name} returned no usable transcript for this video.`);
        }

        const capped = capTranscript(parsed);
        const transcript: TranscriptResult = {
            fullText: capped.fullText,
            segments: capped.segments,
            isAutoGenerated: true,
            truncated: capped.truncated || raw.truncated,
            source: 'gemini',
            transcribedBy: `${provider.name} / ${raw.model}`,
        };
        logger.info('Video transcribed from its audio', 'Transcription', {
            videoId,
            model: raw.model,
            segments: transcript.segments.length,
            characters: transcript.fullText.length,
            truncated: transcript.truncated === true,
        });

        this.options.cache?.set(cacheKey(videoId), transcript, TRANSCRIPTION_TTL_MS);
        await this.disk()?.set(videoId, DISK_CACHE_KEY, transcript);
        return transcript;
    }

    /** Memory first, then disk (when enabled); a disk hit warms the memory cache. */
    private async fromCache(videoId: string): Promise<TranscriptResult | null> {
        const cached = this.options.cache?.get<TranscriptResult>(cacheKey(videoId));
        if (cached) return cached;
        const fromDisk = await this.disk()?.get(videoId, DISK_CACHE_KEY);
        if (fromDisk) this.options.cache?.set(cacheKey(videoId), fromDisk, TRANSCRIPTION_TTL_MS);
        return fromDisk ?? null;
    }

    private disk(): TranscriptDiskCache | undefined {
        return this.options.persistToDisk?.() ? this.options.diskCache : undefined;
    }
}
