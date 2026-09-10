import { spawn } from 'child_process';
import { readdir, readFile, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Platform } from 'obsidian';
import { logger } from './logger';
import { RequestAbortedError } from './youtube-page';
import type { TranscriptOutcome, TranscriptResult, TranscriptSegment } from '../types';

/**
 * Last-resort transcript source: shell out to a locally installed `yt-dlp`.
 *
 * YouTube keeps tightening anonymous caption access (proof-of-origin tokens,
 * per-video bot verdicts), which the in-plugin clients cannot satisfy. When
 * the native paths fail and the user has yt-dlp installed, this service uses
 * its client/impersonation machinery instead. Strictly opt-in via settings
 * (`enableYtDlpFallback`), desktop-only, and the binary is spawned with an
 * argument array — never a shell string.
 */

/** yt-dlp invocation fails after this long even without an abort signal. */
const YTDLP_TIMEOUT_MS = 90_000;

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Settings slice this service reads (re-read at every call, never cached). */
export interface YtDlpSettings {
    enableYtDlpFallback: boolean;
    ytDlpPath: string;
}

/** A youtube timedtext `json3` document (yt-dlp's cheapest machine-readable format). */
interface Json3Document {
    events?: Array<{
        tStartMs?: number;
        dDurationMs?: number;
        segs?: Array<{ utf8?: string }>;
    }>;
}

function disabledOutcome(reason: string): TranscriptOutcome {
    return { ok: false, reason: 'unknown', message: reason };
}

export class YtDlpTranscriptService {
    constructor(private readonly getSettings: () => YtDlpSettings) {}

    /**
     * Fetch a transcript by delegating to yt-dlp. Fails with a typed outcome
     * (never throws) when yt-dlp is absent, disabled, or the download fails —
     * the caller's own failure is already reported by then.
     */
    async fetchTranscriptOutcome(videoId: string, language?: string, signal?: AbortSignal): Promise<TranscriptOutcome> {
        if (!VIDEO_ID_PATTERN.test(videoId)) {
            return disabledOutcome('yt-dlp fallback: invalid video id');
        }
        if (signal?.aborted) throw new RequestAbortedError();
        if (Platform.isMobileApp) {
            return disabledOutcome('yt-dlp fallback is desktop-only');
        }
        const settings = this.getSettings();
        if (!settings.enableYtDlpFallback) {
            return disabledOutcome('yt-dlp fallback is disabled in settings');
        }
        const binary = settings.ytDlpPath?.trim() ?? 'yt-dlp';

        // `??` would keep an empty string — only a non-blank language counts.
        const lang = language && language.trim().length > 0 ? language : 'en';
        const prefix = join(tmpdir(), `ytdlp-${videoId}`);
        const baseArgs = [
            '--skip-download',
            '--no-warnings',
            '--write-subs',
            '--write-auto-subs',
            '--sub-format',
            'json3/vtt/best',
            '-o',
            `${prefix}.%(ext)s`,
        ];
        // Attempt 1: the preferred language (+ its translations). Attempt 2:
        // ALL original-language tracks — YouTube 429-blocks *translated*
        // timedtext downloads outright, and the original language is just as
        // useful since the AI writes the note in the user's language anyway.
        const attempts = [[...baseArgs, '--sub-langs', `${lang}.*,${lang}`], baseArgs];

        let available = false;
        try {
            available = await this.run(binary, ['--version'], signal);
        } catch (error) {
            if (signal?.aborted && error instanceof RequestAbortedError) throw error;
            logger.warn('yt-dlp fallback: binary not runnable', 'YtDlp', {
                binary,
                error: error instanceof Error ? error.message : String(error),
            });
            return disabledOutcome(`yt-dlp binary not runnable at "${binary}"`);
        }
        if (!available) {
            return disabledOutcome(`yt-dlp binary not runnable at "${binary}"`);
        }

        let lastError: string | undefined;
        for (const args of attempts) {
            let runFailed = false;
            try {
                await this.run(binary, args, signal);
            } catch (error) {
                if (signal?.aborted) throw new RequestAbortedError();
                runFailed = true;
                logger.warn('yt-dlp fallback: subtitle download failed', 'YtDlp', {
                    videoId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }

            // yt-dlp exits non-zero when ANY requested track fails (a 429 on a
            // secondary language, say) even though the primary subtitle file
            // already landed — so inspect what actually hit the disk before
            // moving on.
            try {
                const result = await this.readSubtitles(videoId, lang);
                if (result) {
                    return { ok: true, transcript: result };
                }
            } catch (error) {
                if (signal?.aborted) throw new RequestAbortedError();
                logger.warn('yt-dlp fallback: could not read subtitle output', 'YtDlp', {
                    videoId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            lastError = runFailed
                ? 'yt-dlp could not download subtitles for this video'
                : 'yt-dlp produced no subtitle file for this video';
            if (signal?.aborted) throw new RequestAbortedError();
        }
        return disabledOutcome(lastError ?? 'yt-dlp produced no subtitle file for this video');
    }

    /** Spawn yt-dlp with an argument array (never a shell); resolves with the exit code. */
    private run(binary: string, args: string[], signal?: AbortSignal): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const child = spawn(binary, args, { stdio: 'ignore' });
            let settled = false;

            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                fn();
            };
            const onAbort = () => {
                child.kill('SIGKILL');
                finish(() => reject(new RequestAbortedError()));
            };
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                finish(() => reject(new Error(`yt-dlp timed out after ${YTDLP_TIMEOUT_MS}ms`)));
            }, YTDLP_TIMEOUT_MS);
            const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
            if (typeof maybeUnref === 'function') maybeUnref.call(timer);

            signal?.addEventListener('abort', onAbort, { once: true });

            child.on('error', error => finish(() => reject(error)));
            child.on('close', code => finish(() => resolve(code === 0)));
        });
    }

    /** Find, parse, and clean up the subtitle files the run produced. */
    private async readSubtitles(videoId: string, lang: string): Promise<TranscriptResult | null> {
        const dir = tmpdir();
        // readdir yields bare filenames — match on the name, not the path.
        const filePrefix = `ytdlp-${videoId}.`;
        const produced = (await readdir(dir)).filter(name => name.startsWith(filePrefix));
        if (produced.length === 0) return null;

        // Prefer a manual track in the requested language, then any json3,
        // then any vtt — json3 parses losslessly.
        const score = (name: string): number => {
            const lower = name.toLowerCase();
            if (lower.includes(`.${lang}.`) && lower.endsWith('.json3')) return 0;
            if (lower.endsWith('.json3')) return 1;
            if (lower.endsWith('.vtt')) return 2;
            return 9;
        };
        produced.sort((a, b) => score(a) - score(b));

        let result: TranscriptResult | null = null;
        for (const name of produced) {
            const file = join(dir, name);
            // `ytdlp-<id>.<lang>(-orig)?.json3` — the real track language may
            // differ from the requested one when the original-language track
            // was recovered instead of a translation.
            const trackLang = name.slice(filePrefix.length, name.lastIndexOf('.')) || lang;
            try {
                const content = await readFile(file, 'utf8');
                result = name.endsWith('.json3')
                    ? this.parseJson3(content, trackLang)
                    : this.parseVtt(content, trackLang);
                if (result && result.segments.length > 0) break;
            } catch (error) {
                logger.debug('yt-dlp fallback: skipping unreadable subtitle file', 'YtDlp', {
                    file,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        // Best-effort cleanup — temp files must never accumulate.
        for (const name of produced) {
            try {
                await unlink(join(dir, name));
            } catch {
                // A leaked temp file in the OS tmpdir is harmless.
            }
        }
        return result;
    }

    /** Parse youtube timedtext `json3` into segments. */
    private parseJson3(content: string, lang: string): TranscriptResult | null {
        let doc: Json3Document;
        try {
            doc = JSON.parse(content) as Json3Document;
        } catch {
            return null;
        }
        const segments: TranscriptSegment[] = [];
        for (const event of doc.events ?? []) {
            const text = (event.segs ?? [])
                .map(seg => seg.utf8 ?? '')
                .join('')
                .replace(/\s+/g, ' ')
                .trim();
            if (!text) continue;
            segments.push({
                start: (event.tStartMs ?? 0) / 1000,
                duration: (event.dDurationMs ?? 0) / 1000,
                text,
            });
        }
        return this.asResult(segments, lang);
    }

    /** Parse a WebVTT subtitle file into segments (rolling auto-caption cues deduped). */
    private parseVtt(content: string, lang: string): TranscriptResult | null {
        if (!content.startsWith('WEBVTT')) return null;
        const segments: TranscriptSegment[] = [];
        const toSeconds = (stamp: string): number => {
            const [hhmmss = '0', mmm = '0'] = stamp.split('.');
            const parts = hhmmss.split(':').map(part => Number(part) || 0);
            const seconds =
                parts.length === 3
                    ? (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)
                    : (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
            return seconds + Number(mmm) / 1000;
        };
        for (const block of content.split(/\r?\n\r?\n/)) {
            const lines = block.split(/\r?\n/).filter(Boolean);
            const timing = lines.find(line => line.includes('-->'));
            if (!timing) continue;
            const [startRaw, endRaw] = timing.split('-->').map(part => part.trim().split(/\s+/)[0] ?? '');
            const text = lines
                .filter(line => line !== timing && !/^\d+$/.test(line))
                .join(' ')
                .replace(/<[^>]+>/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (!text) continue;
            const start = toSeconds(startRaw!);
            const duration = Math.max(0, toSeconds(endRaw!) - start);
            const previous = segments[segments.length - 1];
            // Auto-generated VTT rolls each cue's text forward — keep only new words.
            if (previous && previous.text === text) continue;
            segments.push({ start, duration, text });
        }
        return this.asResult(segments, lang);
    }

    private asResult(segments: TranscriptSegment[], lang: string): TranscriptResult | null {
        if (segments.length === 0) return null;
        return {
            fullText: segments.map(segment => segment.text).join(' '),
            segments,
            language: lang,
            isAutoGenerated: true,
            truncated: false,
        };
    }
}
