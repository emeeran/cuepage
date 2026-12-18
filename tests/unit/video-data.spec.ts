/**
 * YouTubeVideoService.getVideoData — the metadata path, end to end.
 *
 * Both network seams are faked at their lowest level so everything in between
 * runs for real: `fetch` for YouTube's oEmbed API, and the Obsidian mock's
 * `requestUrl` for the watch page, whose HTML goes through the real
 * `parsePlayerResponse` / `extractVideoDetails`. The cache is the real
 * MemoryCacheService, so caching is asserted by behaviour (no second fetch).
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { YouTubeVideoService } from '../../src/video-data';
import { MemoryCacheService } from '../../src/services/cache/memory-cache';
import { RequestAbortedError } from '../../src/services/youtube-page';
import { MESSAGES } from '../../src/constants/messages';
import { requestUrl } from '../__mocks__/obsidian';

// The fallback path warns on purpose; keep the test output readable.
jest.mock('../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../src/services/logger')>('../../src/services/logger'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const ID = 'dQw4w9WgXcQ';

interface PageDetails {
    title?: string;
    author?: string;
    shortDescription?: string;
    lengthSeconds?: string;
    publishDate?: string;
}

/** Watch-page HTML with the player response embedded the way YouTube ships it. */
function watchPage(details: PageDetails): string {
    const playerResponse = {
        videoDetails: {
            videoId: ID,
            title: details.title,
            author: details.author,
            shortDescription: details.shortDescription,
            lengthSeconds: details.lengthSeconds,
        },
        microformat: { playerMicroformatRenderer: { publishDate: details.publishDate } },
    };
    return `<!DOCTYPE html><html><head></head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(
        playerResponse,
    )};var meta = {};</script></body></html>`;
}

const FULL_PAGE: PageDetails = {
    title: 'Page Title',
    author: 'Page Channel',
    shortDescription: 'Tips &amp; tricks for testing',
    lengthSeconds: '754',
    publishDate: '2024-03-01T09:00:00-08:00',
};

const OEMBED = {
    title: 'oEmbed Title',
    author_name: 'oEmbed Channel',
    thumbnail_url: 'https://i.ytimg.com/vi/x/hq.jpg',
};

type FetchMock = jest.Mock<(url: string, init?: RequestInit) => Promise<unknown>>;
let fetchMock: FetchMock;
const requestUrlMock = requestUrl as unknown as jest.Mock<(req: { url: string }) => Promise<unknown>>;

function oembedReturns(status: number, body: unknown = OEMBED): void {
    fetchMock.mockImplementation(async () => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    }));
}

function pageReturns(html: string): void {
    requestUrlMock.mockImplementation(async () => ({ status: 200, text: html }));
}

function pageFails(error = new Error('net::ERR_CONNECTION_RESET')): void {
    requestUrlMock.mockImplementation(async () => {
        throw error;
    });
}

/** A fetch that only settles when its signal aborts — a hung request. */
function oembedHangs(): void {
    fetchMock.mockImplementation(
        (_url: string, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () =>
                    reject(new DOMException('The operation was aborted.', 'AbortError')),
                );
            }),
    );
}

function service(): YouTubeVideoService {
    return new YouTubeVideoService(new MemoryCacheService());
}

beforeEach(() => {
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    requestUrlMock.mockReset();
    oembedReturns(200);
    pageReturns(watchPage(FULL_PAGE));
});

afterEach(() => {
    jest.useRealTimers();
    delete (global as { fetch?: unknown }).fetch;
});

describe('getVideoData — oEmbed plus the watch-page scrape', () => {
    it('merges both sources: page details, oEmbed channel and thumbnail', async () => {
        const data = await service().getVideoData(ID);

        expect(data).toEqual({
            title: 'Page Title', // the page's title wins when both have one
            description: 'Tips & tricks for testing', // entities decoded
            duration: 754,
            thumbnail: OEMBED.thumbnail_url,
            channelName: 'oEmbed Channel',
            publishedAt: '2024-03-01',
        });
    });

    it('asks oEmbed for this video as JSON', async () => {
        await service().getVideoData(ID);

        const [url] = fetchMock.mock.calls[0] as [string];
        expect(url).toContain('https://www.youtube.com/oembed');
        expect(url).toContain(`watch?v=${ID}`);
        expect(url).toContain('format=json');
        expect(requestUrlMock.mock.calls[0]?.[0]?.url).toBe(`https://www.youtube.com/watch?v=${ID}`);
    });

    it('keeps the oEmbed metadata when the page cannot be fetched', async () => {
        pageFails();

        const data = await service().getVideoData(ID);

        expect(data.title).toBe('oEmbed Title');
        expect(data.channelName).toBe('oEmbed Channel');
        expect(data.description).toBe('No description available');
        expect(data.duration).toBeUndefined();
    });

    it('keeps the oEmbed metadata when the page has no player response', async () => {
        pageReturns('<html><body>consent wall</body></html>');

        const data = await service().getVideoData(ID);

        expect(data.title).toBe('oEmbed Title');
        expect(data.description).toBe('No description available');
    });

    it('never lets a field the page lacks erase one oEmbed supplied', async () => {
        pageReturns(watchPage({ lengthSeconds: '60' })); // no title on the page

        const data = await service().getVideoData(ID);

        expect(data.title).toBe('oEmbed Title');
        expect(data.duration).toBe(60);
    });

    it('falls back to "Unknown Title" when neither source has a title', async () => {
        oembedReturns(200, { author_name: 'X' });
        pageReturns(watchPage({ lengthSeconds: '60' }));

        expect((await service().getVideoData(ID)).title).toBe('Unknown Title');
    });
});

describe('getVideoData — oEmbed failures fall back to the watch page', () => {
    it.each([400, 401, 403, 404, 500])('uses the page alone when oEmbed answers %i', async status => {
        oembedReturns(status, {});

        const data = await service().getVideoData(ID);

        expect(data.title).toBe('Page Title');
        expect(data.channelName).toBe('Page Channel');
        expect(data.duration).toBe(754);
        expect(data.thumbnail).toBe(`https://img.youtube.com/vi/${ID}/hqdefault.jpg`);
    });

    it('uses the page when oEmbed is unreachable (network error)', async () => {
        fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

        expect((await service().getVideoData(ID)).title).toBe('Page Title');
    });

    it('uses the page when oEmbed returns something that is not JSON', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => {
                throw new SyntaxError('Unexpected token < in JSON at position 0');
            },
        });

        expect((await service().getVideoData(ID)).title).toBe('Page Title');
    });

    it('names the video when the page has details but no title', async () => {
        oembedReturns(404, {});
        pageReturns(watchPage({ shortDescription: 'only a description' }));

        const data = await service().getVideoData(ID);

        expect(data.title).toBe(`YouTube Video (${ID})`);
        expect(data.description).toBe('only a description');
    });

    it('treats a hung oEmbed request as a timeout after 15s and still answers from the page', async () => {
        jest.useFakeTimers();
        oembedHangs();

        const pending = service().getVideoData(ID);
        await jest.advanceTimersByTimeAsync(15000);

        expect((await pending).title).toBe('Page Title');
    });
});

describe('getVideoData — when both sources fail', () => {
    it.each([
        [404, `YouTube video not found: ${ID}`],
        [401, 'age-restricted or sign-in required'],
        [403, `Access denied to YouTube video: ${ID}`],
        [400, `Invalid YouTube video ID: ${ID}`],
        [503, MESSAGES.ERRORS.FETCH_VIDEO_DATA(503)],
    ])('reports the oEmbed %i reason, which is the more specific one', async (status, reason) => {
        oembedReturns(status, {});
        pageFails();

        await expect(service().getVideoData(ID)).rejects.toThrow(`Failed to fetch video data: `);
        await expect(service().getVideoData(ID)).rejects.toThrow(reason);
    });

    it('reports a network error when oEmbed is unreachable and the page yields nothing', async () => {
        fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
        pageReturns('<html></html>');

        await expect(service().getVideoData(ID)).rejects.toThrow(MESSAGES.ERRORS.NETWORK_ERROR);
    });

    it('requires a video id', async () => {
        await expect(service().getVideoData('')).rejects.toThrow('Video ID is required');
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('getVideoData — caching', () => {
    it('serves a repeat request from cache without touching the network', async () => {
        const svc = service();
        const first = await svc.getVideoData(ID);
        const calls = [fetchMock.mock.calls.length, requestUrlMock.mock.calls.length];

        const second = await svc.getVideoData(ID);

        expect(second).toEqual(first);
        expect([fetchMock.mock.calls.length, requestUrlMock.mock.calls.length]).toEqual(calls);
    });

    it('hands every caller its own object, so a mutation never leaks into the cache', async () => {
        const svc = service();
        const first = await svc.getVideoData(ID);
        first.title = 'MUTATED';

        expect((await svc.getVideoData(ID)).title).toBe('Page Title');
    });

    it('caches per video', async () => {
        const svc = service();
        await svc.getVideoData(ID);
        await svc.getVideoData('9bZkp7q19f0');

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not cache a failure', async () => {
        const svc = service();
        oembedReturns(404, {});
        pageFails();
        await expect(svc.getVideoData(ID)).rejects.toThrow();

        oembedReturns(200);
        pageReturns(watchPage(FULL_PAGE));
        expect((await svc.getVideoData(ID)).title).toBe('Page Title');
    });
});

describe('getVideoData — cancellation', () => {
    it('refuses to start once the run is cancelled', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(service().getVideoData(ID, controller.signal)).rejects.toBeInstanceOf(RequestAbortedError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('unwinds as a cancellation mid-oEmbed — no fallback scrape, no friendly error', async () => {
        oembedHangs();
        const controller = new AbortController();

        const pending = service().getVideoData(ID, controller.signal);
        await Promise.resolve();
        controller.abort();

        await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
        expect(requestUrlMock).not.toHaveBeenCalled();
    });

    it('unwinds as a cancellation when the cancel lands during the page fetch', async () => {
        const controller = new AbortController();
        requestUrlMock.mockImplementation(async () => {
            controller.abort();
            return { status: 200, text: watchPage(FULL_PAGE) };
        });

        await expect(service().getVideoData(ID, controller.signal)).rejects.toBeInstanceOf(RequestAbortedError);
    });
});

describe('transcript hand-off to the transcript service', () => {
    type TranscriptService = YouTubeVideoService['transcriptService'];

    function withTranscripts(overrides: Partial<Record<keyof TranscriptService, unknown>>) {
        const svc = service();
        const fake = {
            getTranscript: jest.fn(),
            fetchTranscriptOutcome: jest.fn(),
            ...overrides,
        };
        svc.transcriptService = fake as unknown as TranscriptService;
        return { svc, fake };
    }

    it('passes the video, language and signal through and returns only the text', async () => {
        const signal = new AbortController().signal;
        const { svc, fake } = withTranscripts({
            getTranscript: jest.fn(async () => ({
                fullText: 'hello world',
                segments: [{ text: 'hello world', start: 0, duration: 2 }],
                language: 'en',
            })),
        });

        await expect(svc.getTranscript(ID, 'en', signal)).resolves.toEqual({ fullText: 'hello world' });
        expect(fake.getTranscript).toHaveBeenCalledWith(ID, 'en', signal);
    });

    it('returns null when the video has no transcript', async () => {
        const { svc } = withTranscripts({ getTranscript: jest.fn(async () => null) });

        await expect(svc.getTranscript(ID)).resolves.toBeNull();
    });

    it('turns a transcript failure into null — the pipeline then writes a metadata-only note', async () => {
        const { svc } = withTranscripts({
            getTranscript: jest.fn(async () => {
                throw new Error('timedtext 500');
            }),
        });

        await expect(svc.getTranscript(ID)).resolves.toBeNull();
    });

    it('lets a cancellation through instead of reporting "no transcript"', async () => {
        const { svc } = withTranscripts({
            getTranscript: jest.fn(async () => {
                throw new RequestAbortedError();
            }),
        });

        await expect(svc.getTranscript(ID)).rejects.toBeInstanceOf(RequestAbortedError);
    });

    it('hands the typed outcome back untouched, failures included', async () => {
        const signal = new AbortController().signal;
        const outcome = { ok: false, reason: 'restricted', message: 'age-gated' };
        const { svc, fake } = withTranscripts({ fetchTranscriptOutcome: jest.fn(async () => outcome) });

        await expect(svc.fetchTranscriptOutcome(ID, 'de', signal)).resolves.toBe(outcome);
        expect(fake.fetchTranscriptOutcome).toHaveBeenCalledWith(ID, 'de', signal);
    });

    it('empties the disk cache on request, and is a no-op without one', async () => {
        const clear = jest.fn(async () => undefined);
        const withDisk = new YouTubeVideoService(new MemoryCacheService(), {
            diskCache: { clear } as unknown as NonNullable<
                ConstructorParameters<typeof YouTubeVideoService>[1]
            >['diskCache'],
        });

        await withDisk.clearTranscriptCache();
        expect(clear).toHaveBeenCalledTimes(1);
        await expect(service().clearTranscriptCache()).resolves.toBeUndefined();
    });

    it('extracts video ids with the shared validator', () => {
        const svc = service();
        expect(svc.extractVideoId(`https://youtu.be/${ID}?t=42`)).toBe(ID);
        expect(svc.extractVideoId('https://example.com/watch?v=nope')).toBeNull();
    });
});
