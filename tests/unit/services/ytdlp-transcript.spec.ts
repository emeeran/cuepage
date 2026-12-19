/**
 * Unit tests for the opt-in yt-dlp transcript fallback: the security gate on
 * the video id, the disabled/unavailable short-circuits, json3 parsing, and
 * abort semantics. child_process/fs are mocked — no real binary runs.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { RequestAbortedError } from '../../../src/services/youtube-page';
import { YtDlpTranscriptService } from '../../../src/services/ytdlp-transcript';

jest.mock('child_process', () => ({
    spawn: jest.fn(),
}));
jest.mock('fs/promises', () => ({
    readdir: jest.fn(),
    readFile: jest.fn(),
    unlink: jest.fn(),
}));
jest.mock(
    'obsidian',
    () => ({
        Platform: { isMobileApp: false, isDesktopApp: true },
        requestUrl: jest.fn(),
    }),
    { virtual: true },
);
jest.mock('../../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../../src/services/logger')>('../../../src/services/logger'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { spawn } from 'child_process';
import { readdir, readFile, unlink } from 'fs/promises';

const spawnMock = jest.mocked(spawn);
const readdirMock = jest.mocked(readdir);
const readFileMock = jest.mocked(readFile);
const unlinkMock = jest.mocked(unlink);

const JSON3 = JSON.stringify({
    events: [
        { tStartMs: 500, dDurationMs: 1200, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] },
        { tStartMs: 1700, dDurationMs: 800, segs: [{ utf8: 'second line' }] },
        { segs: [{ utf8: '\n' }] },
    ],
});

const enabledSettings = { enableYtDlpFallback: true, ytDlpPath: 'yt-dlp' };

function makeService(settings = enabledSettings): YtDlpTranscriptService {
    return new YtDlpTranscriptService(() => settings);
}

describe('YtDlpTranscriptService', () => {
    /** Queue of spawn outcomes: 'close0' resolves, 'error' emits ENOENT, 'hang' never finishes. */
    let spawnQueue: Array<'close0' | 'close1' | 'error' | 'hang'>;
    let kills: number;

    function queueSpawn(...behaviors: Array<'close0' | 'close1' | 'error' | 'hang'>): void {
        spawnQueue = [...behaviors];
        (spawnMock as unknown as jest.Mock).mockImplementation(() => {
            const behavior = spawnQueue.shift() ?? 'close0';
            const handlers: Record<string, (...args: unknown[]) => void> = {};
            const child = {
                on: (event: string, handler: (...args: unknown[]) => void) => {
                    handlers[event] = handler;
                },
                kill: () => {
                    kills += 1;
                },
                // A failing run (close1) carries yt-dlp's error text on stderr;
                // emitted synchronously so it lands before the close event.
                stderr: {
                    on: (_event: string, handler: (chunk: Buffer) => void) => {
                        if (behavior === 'close1') {
                            handler(Buffer.from('HTTP Error 429: Too Many Requests'));
                        }
                    },
                },
            };
            if (behavior === 'close0') setTimeout(() => handlers.close?.(0), 0);
            if (behavior === 'close1') setTimeout(() => handlers.close?.(1), 0);
            if (behavior === 'error') setTimeout(() => handlers.error?.(new Error('ENOENT')), 0);
            // 'hang': neither — the caller must resolve via abort/timeout.
            return child;
        });
    }

    beforeEach(() => {
        jest.resetAllMocks();
        kills = 0;
        readdirMock.mockResolvedValue([] as never);
        unlinkMock.mockResolvedValue(undefined as never);
    });

    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('short-circuits with a typed failure when disabled — and never spawns', async () => {
        const service = makeService({ enableYtDlpFallback: false, ytDlpPath: 'yt-dlp' });

        const outcome = await service.fetchTranscriptOutcome('dQw4w9WgXcQ');

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain('disabled');
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it('refuses to run for a video id that fails the 11-character gate', async () => {
        const service = makeService();

        const outcome = await service.fetchTranscriptOutcome('../../etc/passwd');

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain('invalid video id');
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it('reports an unrunnable binary as a typed failure', async () => {
        queueSpawn('error');

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ');

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain('not runnable');
    });

    it('parses the json3 output into segments', async () => {
        queueSpawn('close0', 'close0');
        readdirMock.mockResolvedValue(['ytdlp-dQw4w9WgXcQ.en.json3'] as never);
        readFileMock.mockResolvedValue(JSON3 as never);
        unlinkMock.mockResolvedValue(undefined as never);

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en');

        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.transcript.segments).toEqual([
                { start: 0.5, duration: 1.2, text: 'hello world' },
                { start: 1.7, duration: 0.8, text: 'second line' },
            ]);
            expect(outcome.transcript.fullText).toBe('hello world second line');
        }
        // Temp files are cleaned up best-effort.
        expect(unlinkMock).toHaveBeenCalled();
    });

    it('uses a produced subtitle file even when the run exits non-zero', async () => {
        // yt-dlp exits non-zero when ANY requested track fails — the primary
        // file may already be on disk.
        queueSpawn('close0', 'close1');
        readdirMock.mockResolvedValue(['ytdlp-dQw4w9WgXcQ.en.json3'] as never);
        readFileMock.mockResolvedValue(JSON3 as never);

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en');

        expect(outcome.ok).toBe(true);
        if (outcome.ok) expect(outcome.transcript.segments.length).toBe(2);
    });

    it('falls back to ALL original-language tracks when the preferred language yields nothing', async () => {
        // Attempt 1 (en + translations) gets refused; attempt 2 grabs whatever
        // original-language track exists — the AI translates into the user's
        // language anyway.
        queueSpawn('close0', 'close0', 'close0', 'close0');
        readdirMock.mockResolvedValueOnce([] as never).mockResolvedValueOnce(['ytdlp-dQw4w9WgXcQ.ko.json3'] as never);
        readFileMock.mockResolvedValue(JSON3 as never);

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en');

        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.transcript.language).toBe('ko');
            expect(outcome.transcript.segments.length).toBe(2);
        }
        // The second attempt must NOT constrain languages (no --sub-langs arg).
        // spawn call 0 is the --version check; attempt 2 is call index 2.
        const secondCall = String(spawnMock.mock.calls[2]?.[1]);
        expect(secondCall).not.toContain('--sub-langs');
    });

    it('requests only the preferred language and its original, not the translation fan', async () => {
        // Regression: `lang.*` made yt-dlp download every `lang-XX` translation
        // in one run; YouTube's per-IP throttle 429s mid-fan and yt-dlp exits
        // non-zero before the wanted file lands.
        queueSpawn('close0', 'close0');
        readdirMock.mockResolvedValue([] as never);

        await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en');

        const firstCall = String(spawnMock.mock.calls[1]?.[1]);
        expect(firstCall).toContain('en,en-orig');
        expect(firstCall).not.toContain('en.*');
    });

    it('passes --cookies-from-browser when the cookies setting names a browser', async () => {
        queueSpawn('close0', 'close0');
        readdirMock.mockResolvedValue([] as never);

        await makeService({ ...enabledSettings, ytDlpCookiesFromBrowser: 'chrome' }).fetchTranscriptOutcome(
            'dQw4w9WgXcQ',
        );

        const downloadArgs = String(spawnMock.mock.calls[1]?.[1]);
        expect(downloadArgs).toContain('--cookies-from-browser');
        expect(downloadArgs).toContain('chrome');
    });

    it('omits --cookies-from-browser when the cookies setting is blank', async () => {
        queueSpawn('close0', 'close0');
        readdirMock.mockResolvedValue([] as never);

        await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ');

        expect(String(spawnMock.mock.calls[1]?.[1])).not.toContain('--cookies-from-browser');
    });

    it('reports when yt-dlp produced no subtitle file', async () => {
        queueSpawn('close0');
        readdirMock.mockResolvedValue([] as never);

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ');

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain('no subtitle file');
    });

    it('passes the watch URL as the final operand of the download run', async () => {
        // Regression: the fallback used to spawn yt-dlp with options and NO
        // URL — every run exited 2 ("You must provide at least one URL"), and
        // because the loop ignored the exit code, the failure surfaced as the
        // misleading "produced no subtitle file" message.
        queueSpawn('close0', 'close0');
        readdirMock.mockResolvedValue([] as never);

        await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ');

        const downloadArgs = spawnMock.mock.calls[1]?.[1] as string[];
        expect(downloadArgs[downloadArgs.length - 1]).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    });

    it('carries yt-dlp stderr in the failure message when both attempts fail', async () => {
        queueSpawn('close0', 'close1', 'close1');
        readdirMock.mockResolvedValue([] as never);

        const outcome = await makeService().fetchTranscriptOutcome('dQw4w9WgXcQ');

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain('HTTP Error 429: Too Many Requests');
    });

    it('rejects with RequestAbortedError when the caller aborts first', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en', controller.signal)).rejects.toThrow(
            RequestAbortedError,
        );
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it('kills the child and rejects when the caller aborts mid-run', async () => {
        // First spawn (--version) succeeds; the download hangs until the abort.
        queueSpawn('close0', 'hang');
        const controller = new AbortController();

        const pending = makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en', controller.signal);
        // Abort once the download child is actually running.
        while (spawnMock.mock.calls.length < 2) await new Promise(resolve => setTimeout(resolve, 0));
        controller.abort();

        await expect(pending).rejects.toThrow(RequestAbortedError);
        expect(kills).toBeGreaterThan(0);
    });

    it('rejects without spawning when the caller aborts before yt-dlp starts', async () => {
        const controller = new AbortController();

        const pending = makeService().fetchTranscriptOutcome('dQw4w9WgXcQ', 'en', controller.signal);
        controller.abort();

        await expect(pending).rejects.toThrow(RequestAbortedError);
        expect(spawnMock).not.toHaveBeenCalled();
    });
});
