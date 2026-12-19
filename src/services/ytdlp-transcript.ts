import { Platform } from 'obsidian';
import { logger } from './logger';
import { RequestAbortedError } from './youtube-page';
import type { TranscriptOutcome, TranscriptResult, TranscriptSegment } from '../types';

/** The Node built-ins this service needs. */
interface NodeApis {
    spawn: typeof import('child_process').spawn;
    readdir: typeof import('fs/promises').readdir;
    readFile: typeof import('fs/promises').readFile;
    unlink: typeof import('fs/promises').unlink;
    tmpdir: typeof import('os').tmpdir;
    join: typeof import('path').join;
}

let nodeApis: Promise<NodeApis> | undefined;

/**
 * Load the Node built-ins on first use, and only on desktop. Obsidian mobile
 * has no Node: a top-level import would stop the whole plugin from loading
 * there, while this way only the (desktop-only) yt-dlp fallback needs them.
 */
function loadNodeApis(): Promise<NodeApis> {
    if (!Platform.isDesktopApp) {
        return Promise.reject(new Error('yt-dlp needs the Obsidian desktop app'));
    }
    nodeApis ??= Promise.all([import('child_process'), import('fs/promises'), import('os'), import('path')]).then(
        ([childProcess, fs, os, path]) => ({
            spawn: childProcess.spawn,
            readdir: fs.readdir,
            readFile: fs.readFile,
            unlink: fs.unlink,
            tmpdir: os.tmpdir,
            join: (...parts: string[]) => path.join(...parts),
        }),
    );
    return nodeApis;
}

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

/** How much of a failed run's stderr is carried in the failure message. */
const STDERR_TAIL_CHARS = 300;

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Settings slice this service reads (re-read at every call, never cached). */
export interface YtDlpSettings {
    enableYtDlpFallback: boolean;
    ytDlpPath: string;
    ytDlpCookiesFromBrowser?: string;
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

/** What every attempt of one fallback run shares. */
interface AttemptContext {
    binary: string;
    videoId: string;
    lang: string;
    cookiesBrowser: string | undefined;
    signal: AbortSignal | undefined;
}

/**
 * The user-facing reason an attempt produced nothing. A 429 is a transient
 * per-IP throttle — the raw code reads like a permanent wall, so tell the
 * user the remedy: wait, or go authenticated via the cookies setting, which
 * sidesteps it.
 */
function describeFailure(download: { runFailed: boolean; stderrTail: string }, cookiesBrowser?: string): string {
    let message = download.runFailed
        ? `yt-dlp could not download subtitles for this video${download.stderrTail ? ` — ${download.stderrTail}` : ''}`
        : 'yt-dlp produced no subtitle file for this video';
    if (message.includes('429')) {
        message += cookiesBrowser
            ? ' — YouTube is rate-limiting this network; wait a minute, then hit Retry.'
            : ' — YouTube is rate-limiting this network. Wait a minute and retry, or set "yt-dlp cookies browser" in settings to your browser for a lasting fix.';
    }
    return message;
}

/** Binary, language and cookie browser for a run, with their defaults applied. */
function resolveRunOptions(
    settings: YtDlpSettings,
    language?: string,
): { binary: string; lang: string; cookiesBrowser: string | undefined } {
    return {
        binary: settings.ytDlpPath?.trim() ?? 'yt-dlp',
        // `??` would keep an empty string — only a non-blank language counts.
        lang: language && language.trim().length > 0 ? language : 'en',
        cookiesBrowser: settings.ytDlpCookiesFromBrowser?.trim(),
    };
}

/** Sort key for downloaded subtitle files: a manual track in the requested language, then any json3, then any vtt. */
function subtitleScore(name: string, lang: string): number {
    const lower = name.toLowerCase();
    if (lower.includes(`.${lang}.`) && lower.endsWith('.json3')) return 0;
    if (lower.endsWith('.json3')) return 1;
    if (lower.endsWith('.vtt')) return 2;
    return 9;
}

export class YtDlpTranscriptService {
    constructor(private readonly getSettings: () => YtDlpSettings) {}

    /**
     * Fetch a transcript by delegating to yt-dlp. Fails with a typed outcome
     * (never throws) when yt-dlp is absent, disabled, or the download fails —
     * the caller's own failure is already reported by then.
     */
    async fetchTranscriptOutcome(videoId: string, language?: string, signal?: AbortSignal): Promise<TranscriptOutcome> {
        const gate = this.checkEnabled(videoId, signal);
        if (!('settings' in gate)) return gate.outcome;
        const { settings } = gate;
        const { binary, lang, cookiesBrowser } = resolveRunOptions(settings, language);
        const attempts = await this.buildAttempts(videoId, lang, cookiesBrowser);

        if (!(await this.isBinaryRunnable(binary, signal))) {
            return disabledOutcome(`yt-dlp binary not runnable at "${binary}"`);
        }

        const context: AttemptContext = { binary, videoId, lang, cookiesBrowser, signal };
        let lastError: string | undefined;
        for (const [index, args] of attempts.entries()) {
            // A beat between attempts: the first one often ends in a wall of
            // 429s, and an immediate retry hits the same throttle.
            if (index > 0) await this.pauseBetweenAttempts(signal);
            const attempt = await this.runAttempt(context, args);
            if (attempt.transcript) return { ok: true, transcript: attempt.transcript };
            lastError = attempt.error;
            if (signal?.aborted) throw new RequestAbortedError();
        }
        return disabledOutcome(lastError ?? 'yt-dlp produced no subtitle file for this video');
    }

    /** Cheap preconditions; yields the settings to proceed with, or the outcome to return. */
    private checkEnabled(
        videoId: string,
        signal?: AbortSignal,
    ): { settings: YtDlpSettings } | { outcome: TranscriptOutcome } {
        if (!VIDEO_ID_PATTERN.test(videoId)) {
            return { outcome: disabledOutcome('yt-dlp fallback: invalid video id') };
        }
        if (signal?.aborted) throw new RequestAbortedError();
        if (Platform.isMobileApp) {
            return { outcome: disabledOutcome('yt-dlp fallback is desktop-only') };
        }
        const settings = this.getSettings();
        if (!settings.enableYtDlpFallback) {
            return { outcome: disabledOutcome('yt-dlp fallback is disabled in settings') };
        }
        return { settings };
    }

    /** The argv lists for each attempt, in order (the watch URL is appended per run). */
    private async buildAttempts(videoId: string, lang: string, cookiesBrowser?: string): Promise<string[][]> {
        const { join, tmpdir } = await loadNodeApis();
        const prefix = join(tmpdir(), `ytdlp-${videoId}`);
        const baseArgs = [
            '--skip-download',
            '--no-warnings',
            '--write-subs',
            '--write-auto-subs',
            // Per-IP timedtext throttling (HTTP 429) is common on caption
            // downloads; spacing requests out keeps whole attempts from dying.
            '--sleep-requests',
            '1',
            '--sub-format',
            'json3/vtt/best',
            '-o',
            `${prefix}.%(ext)s`,
        ];
        // Browser cookies make requests authenticated: per-account throttling
        // is far more generous than per-IP, and it clears YouTube's anonymous
        // caption (proof-of-origin) wall — the same wall that killed the
        // native path before this fallback was reached. Off by default; the
        // value is a browser name yt-dlp understands (chrome, firefox, …).
        if (cookiesBrowser) baseArgs.push('--cookies-from-browser', cookiesBrowser);
        // Attempt 1: the preferred language and its `-orig` original (two
        // timedtext requests). Requesting the `lang.*` translation fan instead
        // makes yt-dlp download every `lang-XX` variant in one run — YouTube's
        // per-IP throttle trips mid-fan, 429s the rest, and yt-dlp exits
        // non-zero before the wanted file lands. The original language is just
        // as useful anyway: the AI writes the note in the user's language.
        // Attempt 2: ALL tracks, for when the preferred language doesn't exist.
        return [[...baseArgs, '--sub-langs', `${lang},${lang}-orig`], baseArgs];
    }

    /** True when `yt-dlp --version` exits cleanly; a cancelled run still aborts. */
    private async isBinaryRunnable(binary: string, signal?: AbortSignal): Promise<boolean> {
        try {
            return (await this.run(binary, ['--version'], signal)).exitCode === 0;
        } catch (error) {
            if (signal?.aborted && error instanceof RequestAbortedError) throw error;
            logger.warn('yt-dlp fallback: binary not runnable', 'YtDlp', {
                binary,
                error: error instanceof Error ? error.message : String(error),
            });
            return false;
        }
    }

    /** One yt-dlp run plus a look at what it left on disk: a transcript, or the reason it failed. */
    private async runAttempt(
        context: AttemptContext,
        args: string[],
    ): Promise<{ transcript?: TranscriptResult; error?: string }> {
        const { videoId, lang, signal } = context;
        const download = await this.download(context, args);

        // yt-dlp exits non-zero when ANY requested track fails (a 429 on a
        // secondary language, say) even though the primary subtitle file
        // already landed — so inspect what actually hit the disk before
        // moving on.
        try {
            const result = await this.readSubtitles(videoId, lang);
            if (result) return { transcript: result };
        } catch (error) {
            if (signal?.aborted) throw new RequestAbortedError();
            logger.warn('yt-dlp fallback: could not read subtitle output', 'YtDlp', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
        return { error: describeFailure(download, context.cookiesBrowser) };
    }

    /** Spawn yt-dlp for one attempt; a spawn failure is reported, not thrown (unless cancelled). */
    private async download(
        { binary, videoId, signal }: AttemptContext,
        args: string[],
    ): Promise<{ runFailed: boolean; stderrTail: string }> {
        // The watch URL is yt-dlp's positional operand. The id is
        // pattern-gated by the caller, so this is safe as a single argv entry.
        const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
        try {
            const outcome = await this.run(binary, [...args, videoUrl], signal);
            return { runFailed: outcome.exitCode !== 0, stderrTail: outcome.stderrTail };
        } catch (error) {
            if (signal?.aborted) throw new RequestAbortedError();
            logger.warn('yt-dlp fallback: subtitle download failed', 'YtDlp', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return { runFailed: true, stderrTail: '' };
        }
    }

    /**
     * Pause between fallback attempts, abortable by a cancelled run. The timer
     * is unref'd so a short-lived process (tests, plugin unload) is not held
     * open by it.
     */
    private pauseBetweenAttempts(signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(resolve, 2_000);
            const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
            if (typeof maybeUnref === 'function') maybeUnref.call(timer);
            signal?.addEventListener(
                'abort',
                () => {
                    window.clearTimeout(timer);
                    reject(new RequestAbortedError());
                },
                { once: true },
            );
        });
    }

    /**
     * Spawn yt-dlp with an argument array (never a shell); resolves with the
     * exit code and the tail of stderr, so a failure can say WHY (throttle,
     * bot wall, usage error) instead of just "it failed".
     */
    private async run(
        binary: string,
        args: string[],
        signal?: AbortSignal,
    ): Promise<{ exitCode: number; stderrTail: string }> {
        const { spawn } = await loadNodeApis();
        // Loading is async: a cancel that landed meanwhile has already fired its
        // event, so the listener below would never hear it — check before spawning.
        if (signal?.aborted) throw new RequestAbortedError();
        return new Promise((resolve, reject) => {
            const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
            const stderrChunks: Buffer[] = [];
            child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
            let settled = false;

            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                fn();
            };
            const onAbort = () => {
                child.kill('SIGKILL');
                finish(() => reject(new RequestAbortedError()));
            };
            const timer = window.setTimeout(() => {
                child.kill('SIGKILL');
                finish(() => reject(new Error(`yt-dlp timed out after ${YTDLP_TIMEOUT_MS}ms`)));
            }, YTDLP_TIMEOUT_MS);
            const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
            if (typeof maybeUnref === 'function') maybeUnref.call(timer);

            signal?.addEventListener('abort', onAbort, { once: true });

            child.on('error', error => finish(() => reject(error)));
            child.on('close', code =>
                finish(() => {
                    const stderrTail = Buffer.concat(stderrChunks).toString('utf8').slice(-STDERR_TAIL_CHARS).trim();
                    resolve({ exitCode: code ?? -1, stderrTail });
                }),
            );
        });
    }

    /** Find, parse, and clean up the subtitle files the run produced. */
    private async readSubtitles(videoId: string, lang: string): Promise<TranscriptResult | null> {
        const { join, readdir, tmpdir, unlink } = await loadNodeApis();
        const dir = tmpdir();
        // readdir yields bare filenames — match on the name, not the path.
        const filePrefix = `ytdlp-${videoId}.`;
        const produced = (await readdir(dir)).filter(name => name.startsWith(filePrefix));
        if (produced.length === 0) return null;

        // Prefer a manual track in the requested language, then any json3,
        // then any vtt — json3 parses losslessly.
        produced.sort((a, b) => subtitleScore(a, lang) - subtitleScore(b, lang));

        const result = await this.parseProduced(produced, filePrefix, dir, lang);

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

    /** Parse the produced files in preference order; the first with segments wins, else the last parse. */
    private async parseProduced(
        produced: string[],
        filePrefix: string,
        dir: string,
        lang: string,
    ): Promise<TranscriptResult | null> {
        const { join, readFile } = await loadNodeApis();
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
            const [startRaw = '', endRaw = ''] = timing.split('-->').map(part => part.trim().split(/\s+/)[0] ?? '');
            const text = lines
                .filter(line => line !== timing && !/^\d+$/.test(line))
                .join(' ')
                .replace(/<[^>]+>/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (!text) continue;
            const start = toSeconds(startRaw);
            const duration = Math.max(0, toSeconds(endRaw) - start);
            const previous = segments[segments.length - 1];
            // Auto-generated VTT rolls each cue's text forward — keep only new words.
            if (previous?.text === text) continue;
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
