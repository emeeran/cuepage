import {
    TranscriptFailureReason,
    TranscriptOutcome,
    TranscriptResult,
    TranscriptSegment,
    YouTubePluginSettings,
} from '../types';
import { logger } from './logger';
import {
    assertNotAborted,
    decodeEntities,
    type CaptionTrack,
    extractCaptionTracks,
    fetchCaptionContent,
    fetchInnertubePlayerResponse,
    fetchPlayerResponse,
    RequestAbortedError,
    selectCaptionTrack,
} from './youtube-page';
import { TranscriptDiskCache } from './transcript-cache';
import { MemoryCacheService } from './cache/memory-cache';
import type { YtDlpTranscriptService } from './ytdlp-transcript';

/**
 * YouTube transcript extraction service.
 *
 * Fetches the watch page via Obsidian's CORS-free `requestUrl`, parses the
 * embedded `ytInitialPlayerResponse`, selects a caption track (honoring a
 * preferred language), then downloads and parses the timedtext payload.
 *
 * The primary entry point is {@link YouTubeTranscriptService.fetchTranscriptOutcome},
 * which reports *why* a transcript is unavailable (restricted / private /
 * unavailable / no-captions / network) instead of collapsing every failure to
 * null. {@link YouTubeTranscriptService.getTranscript} is kept as a thin legacy
 * wrapper for existing callers.
 */

/** Options a host (the service container) can wire in. All optional. */
export interface TranscriptServiceOptions {
    /** On-disk cache. Only consulted when settings.persistTranscriptCache is on. */
    diskCache?: TranscriptDiskCache;
    /** Live settings accessor, so the persist flag is read at call time. */
    getSettings?: () => YouTubePluginSettings | undefined;
    /** Opt-in yt-dlp fallback for when every native caption path is refused. */
    ytDlp?: YtDlpTranscriptService;
}

/** Memory-bound ceiling: stop appending segments past this many characters. */
export const MAX_TRANSCRIPT_CHARS = 150_000;

/** The slice of `playabilityStatus` we care about when classifying a failure. */
interface PlayabilityStatus {
    status?: string;
    reason?: string;
    /** Error-screen renderer keys (e.g. "playerAgeRestrictedRenderer") double as signals. */
    errorScreen?: Record<string, unknown>;
}

/** Age-gate wording (checked first, because the innertube fallback can bypass it). */
const AGE_GATE_PATTERNS = [
    /sign in to confirm your age/i,
    /age.restricted/i,
    /inappropriate for (some|certain) users/i,
];

/** Region-block wording — also 'restricted', since the cause is out of our hands. */
const REGION_PATTERNS = [/available in your country/i, /available in your region/i, /blocked .{0,40}in your country/i];

const PRIVATE_PATTERNS = [/this video is private/i, /\bprivate video\b/i];

const UNAVAILABLE_PATTERNS = [
    /video unavailable/i,
    /removed by the uploader/i,
    /no longer available/i,
    /has been (removed|deleted|terminated)/i,
    /does not exist/i,
    /\b404\b/,
];

/** Short, user-facing explanations per failure class. */
const FAILURE_MESSAGES: Record<TranscriptFailureReason, string> = {
    restricted: 'This video is age- or region-restricted, so its transcript is unavailable.',
    private: 'This video is private, so its transcript is unavailable.',
    unavailable: 'This video is unavailable — it may have been removed or never existed.',
    'no-captions': 'This video has no caption tracks to transcribe.',
    network: 'The transcript could not be downloaded (network error).',
    unknown: 'The transcript could not be fetched for an unrecognized reason.',
};

/** Ordered player-response signals; the first matching group wins. */
const PLAYABILITY_SIGNALS: Array<{ reason: TranscriptFailureReason; patterns: RegExp[] }> = [
    { reason: 'restricted', patterns: AGE_GATE_PATTERNS },
    { reason: 'restricted', patterns: REGION_PATTERNS },
    { reason: 'private', patterns: PRIVATE_PATTERNS },
    { reason: 'unavailable', patterns: UNAVAILABLE_PATTERNS },
];

/**
 * Map a player response's playability status to a failure reason.
 * Returns null when the video looks playable (or carries no signal at all).
 */
export function classifyPlayability(playerResponse: unknown): TranscriptFailureReason | null {
    const playability = (playerResponse as { playabilityStatus?: PlayabilityStatus } | null | undefined)
        ?.playabilityStatus;
    if (!playability) return null;

    const status = (playability.status ?? '').toUpperCase();
    if (status === 'OK') return null;

    // Renderer keys on the error screen (e.g. "playerAgeRestrictedRenderer")
    // carry as much signal as the human-readable reason, so match on both.
    const text = [playability.reason ?? '', ...Object.keys(playability.errorScreen ?? {})].join(' ');

    const signalled = PLAYABILITY_SIGNALS.find(signal => signal.patterns.some(pattern => pattern.test(text)));
    return signalled ? signalled.reason : reasonFromStatus(status);
}

/**
 * Fallback classification from the bare status when no pattern matched.
 * Any other sign-in wall: we have no better remedy than the innertube
 * fallback, so treat it as restricted and let the caller retry there.
 */
function reasonFromStatus(status: string): TranscriptFailureReason {
    if (status === 'LOGIN_REQUIRED') return 'restricted';
    if (status === 'ERROR' || status === 'UNPLAYABLE') return 'unavailable';
    return 'unknown';
}

/** Prefer YouTube's own wording, falling back to our canned explanation. */
function failureMessage(reason: TranscriptFailureReason, playerResponse: unknown, detail?: string): string {
    if (detail) return detail;
    const youtubeReason = (playerResponse as { playabilityStatus?: PlayabilityStatus } | null | undefined)
        ?.playabilityStatus?.reason;
    return typeof youtubeReason === 'string' && youtubeReason.trim() ? youtubeReason : FAILURE_MESSAGES[reason];
}

/** Extract a readable message from a thrown fetch error. */
function errorMessage(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    return text.trim() || FAILURE_MESSAGES.network;
}

/** Turn the (possibly empty or missing) parse of a caption payload into its final outcome. */
function describeParsedCaptions(
    videoId: string,
    emptyPayload: boolean,
    transcript: TranscriptResult | null,
): TranscriptOutcome {
    if (emptyPayload) {
        logger.warn('Transcript: YouTube served an empty caption payload', 'Transcript', { videoId });
        return {
            ok: false,
            reason: 'unknown',
            message:
                'YouTube refused to serve this caption track (empty response — it now requires a proof-of-origin token for anonymous downloads).',
        };
    }

    if (!transcript) {
        return {
            ok: false,
            reason: 'unknown',
            message: 'Caption payload was malformed (an error page or truncated response), not a caption document.',
        };
    }
    if (transcript.segments.length === 0) {
        logger.warn('Transcript: caption payload parsed but was empty', 'Transcript', { videoId });
        return { ok: false, reason: 'no-captions', message: 'Caption payload was empty.' };
    }

    if (transcript.truncated) {
        logger.warn('Transcript: capped at the character ceiling', 'Transcript', {
            videoId,
            limit: MAX_TRANSCRIPT_CHARS,
        });
    }

    logger.info('Transcript fetched', 'Transcript', {
        videoId,
        language: transcript.language,
        segments: transcript.segments.length,
        length: transcript.fullText.length,
        truncated: transcript.truncated === true,
    });
    return { ok: true, transcript };
}

/**
 * Reject anything that is not a caption document. DOMParser never throws — a
 * malformed payload (HTML error page, consent wall, truncated body) comes back
 * as a <parsererror> document. Callers must not mistake that for a
 * caption-less video.
 */
function assertCaptionDocument(xmlDoc: Document): void {
    if (xmlDoc.getElementsByTagName('parsererror').length > 0) {
        throw new Error('caption payload is not well-formed XML');
    }
    // `<html>` parses as perfectly valid XML — an error page that happens
    // to be well-formed must still not pass as a caption document.
    const root = xmlDoc.documentElement?.tagName ?? '';
    if (root !== 'transcript' && root !== 'timedtext') {
        throw new Error(`caption payload has unexpected root <${root || 'none'}>`);
    }
}

/**
 * Three timedtext shapes: `<text start="" dur="">` (legacy web),
 * `<p t="" d="">` (ANDROID_VR / format=3, times in milliseconds),
 * and `<t ...>` (short-attribute legacy).
 */
function selectCaptionElements(xmlDoc: Document): HTMLCollectionOf<Element> {
    for (const tag of ['text', 'p']) {
        const found = xmlDoc.getElementsByTagName(tag);
        if (found.length > 0) return found;
    }
    return xmlDoc.getElementsByTagName('t');
}

/** Read one caption element into a segment; null when it carries no text. */
function parseCaptionElement(element: Element): TranscriptSegment | null {
    const text = decodeEntities(element.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text) return null;

    const { start, duration } = readCaptionTiming(element);
    return { text, start, duration };
}

/** Start/duration in seconds; the `t`/`d` shape is in milliseconds. */
function readCaptionTiming(element: Element): { start: number; duration: number } {
    const secondsAttr = element.getAttribute('start') ?? element.getAttribute('s');
    const msAttr = secondsAttr === null ? element.getAttribute('t') : null;
    const divisor = secondsAttr === null && msAttr !== null ? 1000 : 1;
    const start = parseFloat(secondsAttr ?? msAttr ?? '0') / divisor;
    const duration = parseFloat(element.getAttribute('dur') ?? element.getAttribute('d') ?? '0') / divisor;
    return { start, duration };
}

/** A transcript after the character ceiling has been applied. */
export interface CappedTranscript {
    segments: TranscriptSegment[];
    fullText: string;
    truncated: boolean;
}

/**
 * Cap a transcript at {@link MAX_TRANSCRIPT_CHARS} so a pathological video
 * cannot balloon memory. This is a source-level ceiling, separate from the
 * prompt-budget trimming PromptService applies downstream.
 */
export function capTranscript(segments: TranscriptSegment[]): CappedTranscript {
    const kept: TranscriptSegment[] = [];
    let length = 0;

    for (const segment of segments) {
        const next = length + segment.text.length + 1;
        if (kept.length > 0 && next > MAX_TRANSCRIPT_CHARS) break;
        kept.push(segment);
        length = next;
    }

    return {
        segments: kept,
        fullText: kept.map(segment => segment.text).join(' '),
        truncated: kept.length < segments.length,
    };
}

export class YouTubeTranscriptService {
    private readonly transcriptTTL = 1000 * 60 * 60 * 24 * 7; // 7 days

    constructor(
        private cache?: MemoryCacheService,
        private options?: TranscriptServiceOptions,
    ) {}

    /**
     * Typed transcript fetch. On success the transcript carries segments,
     * language, ASR flag and a truncation marker; on failure the reason is
     * machine-readable so the UI can explain restricted / private / no-captions.
     *
     * Lookup order: disk (opt-in) → memory → network.
     *
     * Optional run `signal` — a cancelled run stops at the next network
     * boundary instead of finishing the fetch.
     */
    async fetchTranscriptOutcome(videoId: string, language?: string, signal?: AbortSignal): Promise<TranscriptOutcome> {
        if (!videoId) {
            throw new Error('Video ID is required');
        }
        assertNotAborted(signal);

        const cacheKey = language ? `transcript-${videoId}-${language}` : `transcript-${videoId}`;

        const cachedOutcome = await this.lookupCached(cacheKey, videoId, language);
        if (cachedOutcome) return cachedOutcome;

        const outcome = await this.fetchTranscriptFromNetwork(videoId, language, signal);
        const finalOutcome = outcome.ok ? outcome : await this.applyYtDlpFallback(outcome, videoId, language, signal);

        if (finalOutcome.ok) {
            this.cache?.set(cacheKey, finalOutcome.transcript, this.transcriptTTL);
            await this.activeDiskCache?.set(videoId, language, finalOutcome.transcript);
        }

        return finalOutcome;
    }

    /** Disk (opt-in) then memory lookup; a disk hit is promoted into memory. */
    private async lookupCached(
        cacheKey: string,
        videoId: string,
        language?: string,
    ): Promise<TranscriptOutcome | null> {
        const fromDisk = await this.activeDiskCache?.get(videoId, language);
        if (fromDisk) {
            this.cache?.set(cacheKey, fromDisk, this.transcriptTTL);
            return { ok: true, transcript: fromDisk };
        }
        const cached = this.cache?.get<TranscriptResult>(cacheKey);
        return cached ? { ok: true, transcript: cached } : null;
    }

    /**
     * Legacy wrapper kept for existing callers/tests: returns the transcript or
     * null, discarding the typed failure reason. Prefer `fetchTranscriptOutcome`.
     */
    async getTranscript(videoId: string, language?: string, signal?: AbortSignal): Promise<TranscriptResult | null> {
        const outcome = await this.fetchTranscriptOutcome(videoId, language, signal);
        return outcome.ok ? outcome.transcript : null;
    }

    /**
     * Last resort once every native caption path has been refused (YouTube's
     * pot-token / bot gating): the opt-in yt-dlp fallback, when wired and
     * enabled, is the one source that can still serve those videos. Its
     * failure copy is more actionable than the native one — except for
     * no-captions, which must survive as-is so a captionless video keeps
     * producing its metadata-only note.
     */
    private async applyYtDlpFallback(
        native: Extract<TranscriptOutcome, { ok: false }>,
        videoId: string,
        language?: string,
        signal?: AbortSignal,
    ): Promise<TranscriptOutcome> {
        const ytdlp = this.options?.ytDlp;
        const enabled = this.options?.getSettings?.()?.enableYtDlpFallback ?? false;
        if (!ytdlp || !enabled) return native;

        const fallback = await ytdlp.fetchTranscriptOutcome(videoId, language, signal);
        if (!fallback.ok && native.reason === 'no-captions') return native;
        return fallback;
    }

    /**
     * Check if a transcript is available for a video.
     */
    async isTranscriptAvailable(videoId: string): Promise<boolean> {
        const transcript = await this.getTranscript(videoId);
        return transcript !== null && transcript.segments.length > 0;
    }

    /**
     * Disk cache handle, or undefined when the user has not opted in. The flag
     * is read at call time so toggling the setting needs no service rebuild.
     */
    private get activeDiskCache(): TranscriptDiskCache | undefined {
        const persist = this.options?.getSettings?.()?.persistTranscriptCache ?? false;
        if (!persist) return undefined;
        return this.options?.diskCache;
    }

    /** Fetch (and classify) a transcript straight from YouTube. */
    private async fetchTranscriptFromNetwork(
        videoId: string,
        language?: string,
        signal?: AbortSignal,
    ): Promise<TranscriptOutcome> {
        let playerResponse: unknown;
        try {
            playerResponse = await fetchPlayerResponse(videoId, signal);
        } catch (error) {
            // A cancelled run is not a network failure — let it propagate so the
            // caller can unwind the whole run cleanly.
            if (error instanceof RequestAbortedError) throw error;
            logger.warn('Transcript: watch page fetch failed', 'Transcript', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return { ok: false, reason: 'network', message: errorMessage(error) };
        }
        assertNotAborted(signal);

        if (!playerResponse) {
            logger.warn('Transcript: could not parse player response', 'Transcript', { videoId });
            return { ok: false, reason: 'unknown', message: FAILURE_MESSAGES.unknown };
        }

        let reason = classifyPlayability(playerResponse);
        if (reason === 'restricted') {
            playerResponse = await this.retryRestrictedViaInnertube(videoId, playerResponse);
            reason = classifyPlayability(playerResponse);
        }

        if (reason) {
            const message = failureMessage(reason, playerResponse);
            logger.info('Transcript: unavailable', 'Transcript', { videoId, reason });
            return { ok: false, reason, message };
        }

        return this.downloadCaptionTrack(videoId, playerResponse, language, signal);
    }

    /** Pick the best track, download its timedtext payload, and parse it. */
    private async downloadCaptionTrack(
        videoId: string,
        playerResponse: unknown,
        language?: string,
        signal?: AbortSignal,
    ): Promise<TranscriptOutcome> {
        const download = await this.downloadTrackPayload(videoId, playerResponse, language, signal);
        if (!('xml' in download)) return download;
        const { track, xml } = download;

        const emptyPayload = !xml.trim();
        const parsed = this.tryParseCaptionXml(videoId, xml, track);

        // An empty or unparseable payload means YouTube refused the anonymous
        // download (web track URLs now demand a proof-of-origin token). The
        // ANDROID_VR innertube client's track URLs still serve content — retry
        // the whole download through it before giving up.
        if (parsed.failed || emptyPayload || !parsed.transcript || parsed.transcript.segments.length === 0) {
            const recovered = await this.recoverCaptionTrackViaInnertube(videoId, language, signal);
            if (recovered && recovered.segments.length > 0) {
                return { ok: true, transcript: recovered };
            }
        }

        return describeParsedCaptions(videoId, emptyPayload, parsed.transcript);
    }

    /** Select the best caption track and fetch its raw payload, or explain why not. */
    private async downloadTrackPayload(
        videoId: string,
        playerResponse: unknown,
        language?: string,
        signal?: AbortSignal,
    ): Promise<{ track: CaptionTrack; xml: string } | Extract<TranscriptOutcome, { ok: false }>> {
        const tracks = extractCaptionTracks(playerResponse);
        if (tracks.length === 0) {
            logger.info('Transcript: no caption tracks available', 'Transcript', { videoId });
            return { ok: false, reason: 'no-captions', message: FAILURE_MESSAGES['no-captions'] };
        }

        const track = selectCaptionTrack(tracks, language);
        if (!track?.baseUrl) {
            logger.warn('Transcript: no suitable caption track found', 'Transcript', {
                videoId,
                languages: tracks.map(t => t.languageCode),
            });
            return { ok: false, reason: 'no-captions', message: FAILURE_MESSAGES['no-captions'] };
        }

        try {
            return { track, xml: await fetchCaptionContent(track.baseUrl, signal) };
        } catch (error) {
            if (error instanceof RequestAbortedError) throw error;
            logger.warn('Transcript: caption download failed', 'Transcript', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return { ok: false, reason: 'network', message: errorMessage(error) };
        }
    }

    /** Parse a timedtext payload, logging (not throwing) when it is not a caption document. */
    private tryParseCaptionXml(
        videoId: string,
        xml: string,
        track: CaptionTrack,
    ): { transcript: TranscriptResult | null; failed: boolean } {
        try {
            return {
                transcript: this.parseXMLTranscript(xml, track.languageCode || 'en', track.kind === 'asr'),
                failed: false,
            };
        } catch (error) {
            logger.warn('Transcript: caption payload was not parseable XML', 'Transcript', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return { transcript: null, failed: true };
        }
    }

    /**
     * Age-restriction fallback.
     *
     * The watch page hides `captions` behind an age/sign-in gate. YouTube's
     * public innertube player endpoint, called with an ANDROID client context,
     * still serves a player response (caption tracks included) for many of
     * those videos without credentials — so we retry there exactly once, then
     * continue through the same timedtext fetch. No API key is needed for the
     * ANDROID client, so none is sent. Uses `requestUrl` (CORS-free), never
     * `fetch`. Returns the original response untouched when the endpoint fails,
     * which keeps the caller's 'restricted' outcome intact.
     */
    private async retryRestrictedViaInnertube(videoId: string, original: unknown): Promise<unknown> {
        const fallback = await this.requestInnertubePlayer(videoId);
        if (!fallback || typeof fallback !== 'object' || extractCaptionTracks(fallback).length === 0) {
            logger.debug('Transcript: innertube fallback returned no caption tracks', 'Transcript', { videoId });
            return original;
        }

        logger.info('Transcript: recovered caption tracks via innertube fallback', 'Transcript', { videoId });
        return fallback;
    }

    /**
     * Second-chance caption source: the ANDROID_VR innertube client's track
     * URLs still serve content where the web watch-page track URLs are
     * refused. Returns null on any failure — the caller keeps its typed
     * outcome in that case.
     */
    private async recoverCaptionTrackViaInnertube(
        videoId: string,
        language: string | undefined,
        signal?: AbortSignal,
    ): Promise<TranscriptResult | null> {
        try {
            const playerResponse = await fetchInnertubePlayerResponse(videoId);
            const tracks = extractCaptionTracks(playerResponse);
            const track = selectCaptionTrack(tracks, language) ?? tracks[0];
            if (!track?.baseUrl) {
                logger.info('Transcript: innertube recovery found no caption tracks', 'Transcript', { videoId });
                return null;
            }
            const xml = await fetchCaptionContent(track.baseUrl, signal);
            if (!xml.trim()) return null;
            logger.info('Transcript: recovered caption track via innertube VR client', 'Transcript', {
                videoId,
                language: track.languageCode,
            });
            return this.parseXMLTranscript(xml, track.languageCode || 'en', track.kind === 'asr');
        } catch (error) {
            logger.warn('Transcript: innertube caption recovery failed', 'Transcript', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    /** POST YouTube's innertube player API for this video; null on any failure. */
    private async requestInnertubePlayer(videoId: string): Promise<unknown> {
        try {
            return await fetchInnertubePlayerResponse(videoId);
        } catch (error) {
            logger.warn('Transcript: innertube fallback failed', 'Transcript', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    /**
     * Parse a timedtext XML payload into segments.
     * Handles both the default `<text start="" dur="">` shape and the
     * srv3 `<t s="" d="">` shape so we are robust to YouTube's format variance.
     */
    private parseXMLTranscript(xmlText: string, language: string, autoGenerated: boolean): TranscriptResult {
        const xmlDoc = new DOMParser().parseFromString(xmlText, 'text/xml');
        assertCaptionDocument(xmlDoc);

        const elements = selectCaptionElements(xmlDoc);
        const segments: TranscriptSegment[] = [];
        for (let i = 0; i < elements.length; i++) {
            const element = elements[i];
            const segment = element ? parseCaptionElement(element) : null;
            if (segment) segments.push(segment);
        }

        const capped = capTranscript(segments);
        return {
            fullText: capped.fullText,
            segments: capped.segments,
            language,
            isAutoGenerated: autoGenerated,
            truncated: capped.truncated,
        };
    }
}
