import { requestUrl } from 'obsidian';
import { logger } from './logger';

/**
 * Shared, proxy-free access to YouTube watch-page data.
 *
 * Obsidian's `requestUrl` runs in the desktop main process and is not subject
 * to browser CORS rules, so we can fetch `https://www.youtube.com/watch?v=…`
 * directly — no third-party CORS proxy required. We then parse the embedded
 * `ytInitialPlayerResponse` JSON via brace-balanced extraction (far more
 * robust than regex scraping of a shape YouTube changes frequently).
 */

export interface CaptionTrack {
    baseUrl: string;
    languageCode: string;
    name?: string;
    kind?: string;
}

export interface VideoPageDetails {
    description?: string;
    duration?: number;
    publishedAt?: string;
    title?: string;
    channelName?: string;
}

/** Hard ceiling for any single YouTube request so a hung one cannot stall a run. */
export const YOUTUBE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Thrown when a run's AbortSignal fired. Services let it propagate (it is never
 * classified as a network failure) and the pipeline turns it into a clean
 * "cancelled" result instead of an error notice.
 */
export class RequestAbortedError extends Error {
    constructor() {
        super('Request aborted');
        this.name = 'RequestAbortedError';
    }
}

/** Throws as soon as the run has been cancelled. A no-op without a signal. */
export function assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new RequestAbortedError();
}

/** Fetch the raw HTML of a YouTube watch page without any CORS proxy. */
export async function fetchYouTubePage(videoId: string, signal?: AbortSignal): Promise<string> {
    assertNotAborted(signal);
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const response = await withTimeout(
        requestUrl({
            url,
            method: 'GET',
            headers: {
                // A normal browser UA avoids YouTube's "unsupported browser" shells.
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                // Deliberately no Accept-Language: sending one biases YouTube's
                // caption track list (and default track order) toward that locale.
            },
        }),
        YOUTUBE_REQUEST_TIMEOUT_MS,
        signal,
    );
    assertNotAborted(signal);
    return response.text;
}

/** The assignment YouTube embeds the player response behind in watch-page HTML. */
const PLAYER_RESPONSE_MARKER = 'ytInitialPlayerResponse';

/** Index just past the string literal opening at `openIdx`, or the end of input. */
function skipStringLiteral(html: string, openIdx: number): number {
    const quote = html[openIdx];
    for (let i = openIdx + 1; i < html.length; i++) {
        const ch = html[i];
        if (ch === '\\') {
            i++;
        } else if (ch === quote) {
            return i + 1;
        }
    }
    return html.length;
}

/** Index just past a `//` comment starting at `start`, or the end of input. */
function skipLineComment(html: string, start: number): number {
    const end = html.indexOf('\n', start);
    return end === -1 ? html.length : end + 1;
}

/** Index just past a block comment starting at `start`, or the end of input. */
function skipBlockComment(html: string, start: number): number {
    const end = html.indexOf('*/', start + 2);
    return end === -1 ? html.length : end + 2;
}

/**
 * Index of the next code character at or after `i`, skipping over any string
 * literal or comment that starts there. Returns `i` unchanged when the
 * character at `i` is plain code.
 */
function skipStringOrComment(html: string, i: number): number {
    const ch = html[i];
    const next = html[i + 1];

    if (ch === '"' || ch === "'") return skipStringLiteral(html, i);
    if (ch === '/' && next === '/') return skipLineComment(html, i);
    if (ch === '/' && next === '*') return skipBlockComment(html, i);
    return i;
}

/**
 * Walk forward from `start` (an opening `{`) to its matching `}` and parse the
 * slice. String literals (double- and single-quoted, with escapes), `//` line
 * comments and block comments are skipped wholesale, so braces and quotes
 * inside any of them do not prematurely terminate the object. Regex literals
 * are deliberately NOT detected — disambiguating division from a regex is too
 * risky to get right on minified output.
 *
 * Returns the parsed object, or null when the JSON is unbalanced or invalid.
 */
function extractJsonObject(html: string, start: number): unknown {
    let depth = 0;

    let i = start;
    while (i < html.length) {
        const skipped = skipStringOrComment(html, i);
        if (skipped !== i) {
            i = skipped;
            continue;
        }

        const ch = html[i];
        if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(start, i + 1));
                } catch (error) {
                    logger.debug('Failed to parse ytInitialPlayerResponse JSON', 'YouTubePage', {
                        error: error instanceof Error ? error.message : String(error),
                    });
                    return null;
                }
            }
        }
        i++;
    }
    return null;
}

/**
 * The parts of a player response this module reads. It is remote JSON, so every
 * leaf is `unknown` and checked at runtime before use.
 */
export interface PlayerResponse {
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: unknown } };
    videoDetails?: { shortDescription?: unknown; lengthSeconds?: unknown; title?: unknown; author?: unknown };
    microformat?: { playerMicroformatRenderer?: { publishDate?: unknown } };
    playabilityStatus?: unknown;
}

/** A raw caption-track entry, before validation. */
interface RawCaptionTrack {
    baseUrl?: unknown;
    languageCode?: unknown;
    name?: { simpleText?: unknown };
    kind?: unknown;
}

/** `value` as the shape `T` when it is an object at all; its leaves are still checked by the reader. */
const asObject = <T extends object>(value: unknown): T | undefined =>
    value !== null && typeof value === 'object' ? (value as T) : undefined;
const asPlayerResponse = (value: unknown): PlayerResponse | undefined => asObject<PlayerResponse>(value);

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * Extract and parse the `ytInitialPlayerResponse` object from watch-page HTML.
 * Uses brace balancing that respects string literals and comments, so braces
 * inside strings or comments do not prematurely terminate the object. If the
 * first `ytInitialPlayerResponse =` occurrence yields no valid JSON, later
 * occurrences are tried before giving up.
 */
export function parsePlayerResponse(html: string): PlayerResponse | null {
    let from = 0;
    for (;;) {
        const markerIdx = html.indexOf(PLAYER_RESPONSE_MARKER, from);
        if (markerIdx === -1) return null;

        const start = html.indexOf('{', markerIdx + PLAYER_RESPONSE_MARKER.length);
        if (start === -1) return null;

        const parsed = extractJsonObject(html, start);
        const response = asPlayerResponse(parsed);
        if (response) return response;

        // This occurrence was malformed — keep scanning subsequent ones.
        from = start + 1;
    }
}

/** Decode the common HTML/unicode entities YouTube embeds in JSON strings. */
export function decodeEntities(text: string): string {
    if (!text) return '';
    return text
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"');
}

/** Extract caption tracks from a parsed player response. */
export function extractCaptionTracks(playerResponse: unknown): CaptionTrack[] {
    const tracks = asPlayerResponse(playerResponse)?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(tracks)) return [];
    return (tracks as unknown[]).map(raw => {
        const track = asObject<RawCaptionTrack>(raw) ?? {};
        return {
            baseUrl: optionalString(track.baseUrl) ?? '',
            languageCode: optionalString(track.languageCode) ?? '',
            name: optionalString(track.name?.simpleText),
            kind: optionalString(track.kind),
        };
    });
}

/** Apply `transform` to a value only when it is a string. */
function mapString<T>(value: unknown, transform: (text: string) => T): T | undefined {
    return typeof value === 'string' ? transform(value) : undefined;
}

/** Drop undefined entries so absent details stay absent rather than present-but-undefined. */
function withoutUndefined<T extends object>(candidate: { [K in keyof T]?: T[K] | undefined }): T {
    return Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== undefined)) as T;
}

/** `lengthSeconds` arrives as a string; undefined when absent or not a number. */
function parseLengthSeconds(value: unknown): number | undefined {
    if (typeof value !== 'string') return undefined;
    const seconds = parseInt(value, 10);
    return Number.isNaN(seconds) ? undefined : seconds;
}

/** Extract supplementary metadata (description, duration, publish date) from a player response. */
export function extractVideoDetails(playerResponse: unknown): VideoPageDetails {
    const response = asPlayerResponse(playerResponse);
    const videoDetails = response?.videoDetails;
    const publishDate = response?.microformat?.playerMicroformatRenderer?.publishDate;

    return withoutUndefined<VideoPageDetails>({
        description: mapString(videoDetails?.shortDescription, decodeEntities),
        duration: parseLengthSeconds(videoDetails?.lengthSeconds),
        title: mapString(videoDetails?.title, value => value),
        channelName: mapString(videoDetails?.author, value => value),
        publishedAt: mapString(publishDate, value => value.split('T')[0]),
    });
}

/** Pick the best caption track given an optional preferred language. */
export function selectCaptionTrack(tracks: CaptionTrack[], language?: string): CaptionTrack | undefined {
    if (tracks.length === 0) return undefined;

    // For a given language, prefer a manually-authored track over an auto-generated ("asr") one.
    const pickByLanguage = (lang: string): CaptionTrack | undefined => {
        const matches = tracks.filter(
            t => t.languageCode === lang || t.languageCode.startsWith(`${lang}-`) || t.languageCode.startsWith(lang),
        );
        if (matches.length === 0) return undefined;
        return matches.find(t => t.kind !== 'asr') ?? matches[0];
    };

    if (language) {
        const hit = pickByLanguage(language);
        if (hit) return hit;
    }

    // Default to English, then the first manual track, then the first track overall.
    return pickByLanguage('en') ?? tracks.find(t => t.kind !== 'asr') ?? tracks[0];
}

/** Only YouTube's timedtext host may be asked for caption payloads — a player
 * response is remote-controlled, so never fetch an arbitrary URL from it.
 * Real caption URLs are `…/api/timedtext?…` (the bare `/timedtext` legacy
 * shape is accepted too). */
const CAPTION_HOST_PATTERN = /^https:\/\/([^/]+\.)?youtube\.com\/(?:api\/)?timedtext/;

/** Fetch the raw caption payload (timedtext XML) for a caption track. */
export async function fetchCaptionContent(baseUrl: string, signal?: AbortSignal): Promise<string> {
    assertNotAborted(signal);
    if (!CAPTION_HOST_PATTERN.test(baseUrl)) {
        logger.warn('Refusing non-YouTube caption URL', 'YouTubePage', {
            host: new URL(baseUrl, 'https://www.youtube.com').hostname,
        });
        throw new Error('Caption track URL is not a YouTube timedtext endpoint');
    }
    // Fetch the baseUrl as-is. YouTube returns timedtext XML by default
    // (either <text start="" dur=""> or <t s="" d=""> elements); the parser
    // handles both shapes. Avoid forcing fmt=srv3/json3, which changes the
    // element structure and can silently yield an empty parse.
    const response = await withTimeout(requestUrl({ url: baseUrl, method: 'GET' }), YOUTUBE_REQUEST_TIMEOUT_MS, signal);
    assertNotAborted(signal);
    return response.text;
}

/**
 * Fetch the watch page and return its parsed player response, or null.
 * Centralizes the page fetch + parse so callers don't repeat themselves.
 */
export async function fetchPlayerResponse(
    videoId: string,
    signal?: AbortSignal,
): Promise<ReturnType<typeof parsePlayerResponse>> {
    const html = await fetchYouTubePage(videoId, signal);
    return parsePlayerResponse(html);
}

/**
 * Thrown when a {@link withTimeout} deadline expires. Typed so callers can
 * distinguish "the request was too slow" from "the network is down" without
 * matching on message text.
 */
export class RequestTimedOutError extends Error {
    constructor(ms: number) {
        super(`Timed out after ${ms}ms`);
        this.name = 'RequestTimedOutError';
    }
}

/**
 * Reject a promise after `ms` — or as soon as `signal` aborts — so a hung
 * request cannot stall the pipeline. Shared beyond this module: the video-data
 * oEmbed fetch races the same deadline.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
    let timer: number | undefined;
    let onAbort: (() => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new RequestTimedOutError(ms)), ms);
        if (signal) {
            if (signal.aborted) {
                reject(new RequestAbortedError());
            } else {
                onAbort = () => reject(new RequestAbortedError());
                signal.addEventListener('abort', onAbort, { once: true });
            }
        }
    });
    // If the fetch wins the race, the deadline rejection must stay handled.
    deadline.catch(() => undefined);

    try {
        return await Promise.race([promise, deadline]);
    } finally {
        if (timer) window.clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
}

/** YouTube's innertube player endpoint. */
const INNERTUBE_PLAYER_ENDPOINT = 'https://www.youtube.com/youtubei/v1/player';

/**
 * ANDROID client context. This client still serves player responses (caption
 * tracks included) without credentials, and needs no API key — so none is sent.
 *
 * PINNED VERSION: YouTube eventually retires old client versions and the
 * age-restriction fallback silently degrades to `restricted`. When that day
 * comes, bump INNERTUBE_ANDROID_CLIENT_VERSION — the warn log in
 * fetchInnertubePlayerResponse makes the degradation visible in the console.
 */
const INNERTUBE_CLIENT_NAME = 'ANDROID_VR';
const INNERTUBE_CLIENT_VERSION = '1.60.19';
const INNERTUBE_CLIENT_USER_AGENT = 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L) gzip';
const INNERTUBE_CLIENT_CONTEXT = {
    context: {
        client: {
            clientName: INNERTUBE_CLIENT_NAME,
            clientVersion: INNERTUBE_CLIENT_VERSION,
            deviceMake: 'Oculus',
            deviceModel: 'Quest 3',
            osName: 'Android',
            osVersion: '12L',
            hl: 'en',
            gl: 'US',
        },
    },
};

/**
 * Ask YouTube's innertube player API for a video's player response.
 *
 * This is the age-restriction fallback: the watch page hides `captions` behind
 * an age/sign-in gate, while the ANDROID innertube client frequently returns
 * them without credentials. Thrown on any non-2xx or transport failure, so the
 * caller can fall back to its original (restricted) result.
 */
export async function fetchInnertubePlayerResponse(videoId: string): Promise<unknown> {
    const response = await withTimeout(
        requestUrl({
            url: INNERTUBE_PLAYER_ENDPOINT,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': INNERTUBE_CLIENT_USER_AGENT,
            },
            body: JSON.stringify({
                ...INNERTUBE_CLIENT_CONTEXT,
                videoId,
            }),
        }),
        YOUTUBE_REQUEST_TIMEOUT_MS,
    );

    const json = response.json as unknown;
    if (!json || typeof json !== 'object') {
        throw new Error('innertube response was not a JSON object');
    }
    return json;
}
