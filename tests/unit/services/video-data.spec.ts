/**
 * The video-data metadata path: oEmbed via Obsidian's CORS-free `requestUrl`,
 * watch-page enrichment, and the fallback ordering.
 *
 * Pinned regression: the oEmbed fetch used to run on renderer `fetch`, which
 * stalls under CORS/Electron networking while the system network is healthy —
 * the run then died with "Request timed out. Please check your internet
 * connection" even though the watch-page path (requestUrl) worked fine.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { requestUrl } from 'obsidian';
import { YouTubeVideoService } from '../../../src/video-data';
import { RequestTimedOutError, YOUTUBE_REQUEST_TIMEOUT_MS } from '../../../src/services/youtube-page';
import { YtDlpTranscriptService } from '../../../src/services/ytdlp-transcript';

jest.mock('../../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../../src/services/logger')>('../../../src/services/logger'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// The yt-dlp fallback is injected by the video-data constructor; mock the class
// so the wiring test can capture the instance and its settings accessor without
// spawning a real binary.
jest.mock('../../../src/services/ytdlp-transcript', () => ({
    YtDlpTranscriptService: jest.fn(),
}));

const requestUrlMock = requestUrl as unknown as jest.Mock;

const VIDEO_ID = 'dQw4w9WgXcQ';
const OEMBED_FRAGMENT = 'youtube.com/oembed';

const OEMBED_BODY = {
    title: 'OEmbed Title',
    thumbnail_url: 'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    author_name: 'OEmbed Channel',
};

/** Minimal watch page: just the marker plus the player response the parser reads. */
const watchHtml = (title: string): string =>
    `<script>var ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: {
            title,
            shortDescription: 'Page description',
            lengthSeconds: '61',
            author: 'Page Channel',
        },
        microformat: { playerMicroformatRenderer: { publishDate: '2024-02-03T00:00:00Z' } },
    })};</script>`;

/** Stub both YouTube endpoints; each result may be a value or a rejected/resolving promise. */
const stubYouTube = (oembedResult: unknown, watchResult: unknown): void => {
    requestUrlMock.mockImplementation((...args: unknown[]) => {
        const params = args[0] as { url: string };
        return params.url.includes(OEMBED_FRAGMENT) ? Promise.resolve(oembedResult) : watchResult;
    });
};

const oembedOk = () => ({ status: 200, json: { ...OEMBED_BODY } });
const watchOk = (title = 'Page Title') => ({ status: 200, text: watchHtml(title) });

describe('YouTubeVideoService metadata', () => {
    let service: YouTubeVideoService;

    beforeEach(() => {
        requestUrlMock.mockReset();
        service = new YouTubeVideoService();
    });

    it('enriches oEmbed metadata with the watch-page scrape', async () => {
        stubYouTube(oembedOk(), watchOk());

        // Title/description/duration/publishedAt come from the page. Channel and
        // thumbnail stay oEmbed's: the scrape merges under different keys
        // (`channelName`, no thumbnail) and oEmbed is authoritative for both.
        await expect(service.getVideoData(VIDEO_ID)).resolves.toEqual({
            title: 'Page Title',
            description: 'Page description',
            duration: 61,
            thumbnail: OEMBED_BODY.thumbnail_url,
            channelName: 'OEmbed Channel',
            publishedAt: '2024-02-03',
        });

        expect(requestUrlMock).toHaveBeenCalledWith(
            expect.objectContaining({ url: expect.stringContaining(OEMBED_FRAGMENT) }),
        );
    });

    it('keeps oEmbed-only data when the watch page yields no player response', async () => {
        stubYouTube(oembedOk(), { status: 200, text: '<html>no player response here</html>' });

        await expect(service.getVideoData(VIDEO_ID)).resolves.toEqual({
            title: 'OEmbed Title',
            description: 'No description available',
            thumbnail: OEMBED_BODY.thumbnail_url,
            channelName: 'OEmbed Channel',
        });
    });

    it('falls back to the watch page when oEmbed answers non-2xx', async () => {
        stubYouTube({ status: 404 }, watchOk('Recovered From 404'));

        await expect(service.getVideoData(VIDEO_ID)).resolves.toMatchObject({ title: 'Recovered From 404' });
    });

    it('recovers from an oEmbed deadline timeout via the watch page (renderer-fetch regression)', async () => {
        stubYouTube(
            Promise.reject(new RequestTimedOutError(YOUTUBE_REQUEST_TIMEOUT_MS)),
            watchOk('Recovered From Timeout'),
        );

        await expect(service.getVideoData(VIDEO_ID)).resolves.toMatchObject({ title: 'Recovered From Timeout' });
    });

    it('maps an exhausted timeout to the friendly connection message', async () => {
        stubYouTube(
            Promise.reject(new RequestTimedOutError(YOUTUBE_REQUEST_TIMEOUT_MS)),
            Promise.reject(new Error('URL request failed')),
        );

        await expect(service.getVideoData(VIDEO_ID)).rejects.toThrow(
            'Failed to fetch video data: Request timed out. Please check your internet connection and try again.',
        );
    });

    it('maps a non-JSON oEmbed body to the parse-failure message', async () => {
        stubYouTube(
            {
                status: 200,
                get json(): never {
                    throw new Error('Expected JSON body');
                },
            },
            Promise.reject(new Error('URL request failed')),
        );

        await expect(service.getVideoData(VIDEO_ID)).rejects.toThrow(
            'Failed to fetch video data: Failed to parse YouTube response. The service may be temporarily unavailable.',
        );
    });

    it('propagates a cancelled run as a cancellation, before any request goes out', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(service.getVideoData(VIDEO_ID, controller.signal)).rejects.toThrow('Request aborted');
        expect(requestUrlMock).not.toHaveBeenCalled();
    });

    it('routes a bot-gated transcript through the wired yt-dlp fallback', async () => {
        const ytdlpCtor = YtDlpTranscriptService as unknown as jest.Mock;
        const ytdlpInstance = {
            fetchTranscriptOutcome: jest.fn(async () => ({
                ok: true,
                transcript: { fullText: 'fallback words', segments: [], language: 'en' },
            })),
        };
        ytdlpCtor.mockReset();
        ytdlpCtor.mockImplementation(() => ytdlpInstance);

        const settings = { enableYtDlpFallback: true, ytDlpPath: '/home/em/.local/bin/yt-dlp' };
        const wired = new YouTubeVideoService(undefined, {
            getSettings: () => settings as never,
        });

        // Native paths all refused — every YouTube request rejects.
        requestUrlMock.mockImplementation(() => Promise.reject(new Error('URL request failed')));

        const outcome = await wired.fetchTranscriptOutcome(VIDEO_ID);

        // The constructor must have been invoked exactly once, with a live
        // settings accessor (regression guard: the fallback used to be dead
        // code — implemented, tested, and never wired in).
        expect(ytdlpCtor).toHaveBeenCalledTimes(1);
        const ctorArg = ytdlpCtor.mock.calls[0]?.[0] as () => unknown;
        expect(ctorArg()).toEqual({ enableYtDlpFallback: true, ytDlpPath: '/home/em/.local/bin/yt-dlp' });
        expect(ytdlpInstance.fetchTranscriptOutcome).toHaveBeenCalledWith(VIDEO_ID, undefined, undefined);
        expect(outcome.ok).toBe(true);
    });
});
