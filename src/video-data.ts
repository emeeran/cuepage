import { requestUrl } from 'obsidian';
import { API_ENDPOINTS } from './ai/api';
import { MESSAGES } from './constants/index';
import { ValidationUtils } from './validation';
import { TranscriptOutcome, VideoData, YouTubePluginSettings } from './types';
import { YouTubeTranscriptService } from './services/transcript-service';
import { MemoryCacheService } from './services/cache/memory-cache';
import { TranscriptDiskCache } from './services/transcript-cache';
import { YtDlpTranscriptService } from './services/ytdlp-transcript';
import {
    assertNotAborted,
    extractVideoDetails,
    fetchYouTubePage,
    parsePlayerResponse,
    RequestAbortedError,
    RequestTimedOutError,
    withTimeout,
    YOUTUBE_REQUEST_TIMEOUT_MS,
} from './services/youtube-page';
import { logger } from './services/logger';

/**
 * YouTube video data extraction service
 */

export interface EnhancedVideoData extends VideoData {
    duration?: number;
    thumbnail?: string;
    channelName?: string;
    publishedAt?: string;
}

/**
 * Metadata as either source (oEmbed or the watch-page scrape) returns it.
 * Only `title` is guaranteed; {@link YouTubeVideoService.getVideoData} fills in
 * the placeholders for everything else.
 */
type VideoMetadata = {
    title: string;
    description?: string;
    duration?: number;
    thumbnail?: string;
    channelName?: string;
    publishedAt?: string;
};

/** Map a non-2xx oEmbed status to the error the user should see. */
function oembedStatusError(videoId: string, status: number): Error {
    if (status === 400) {
        return new Error(`Invalid YouTube video ID: ${videoId}. Please check the URL and try again.`);
    }
    if (status === 401) {
        // 401 from oEmbed usually means age-restricted or sign-in required.
        return new Error(`YouTube would not serve metadata for ${videoId} (age-restricted or sign-in required).`);
    }
    if (status === 404) {
        return new Error(
            `YouTube video not found: ${videoId}. The video may be private, deleted, or the ID is incorrect.`,
        );
    }
    if (status === 403) {
        return new Error(`Access denied to YouTube video: ${videoId}. The video may be private or restricted.`);
    }
    return new Error(MESSAGES.ERRORS.FETCH_VIDEO_DATA(status));
}

/** Optional wiring the service container supplies. */
export interface VideoServiceOptions {
    /** Live settings accessor so toggles (e.g. the disk cache) apply immediately. */
    getSettings?: () => YouTubePluginSettings | undefined;
    /** On-disk transcript cache; only consulted when settings.persistTranscriptCache is on. */
    diskCache?: TranscriptDiskCache;
}

export class YouTubeVideoService {
    private readonly metadataTTL = 1000 * 60 * 30; // 30 minutes
    public transcriptService: YouTubeTranscriptService;
    private diskCache?: TranscriptDiskCache;

    constructor(
        private cache?: MemoryCacheService,
        options: VideoServiceOptions = {},
    ) {
        this.diskCache = options.diskCache;
        this.transcriptService = new YouTubeTranscriptService(cache, {
            diskCache: this.diskCache,
            getSettings: options.getSettings,
            // Last-resort caption source for videos whose native caption paths
            // are bot-gated. Its settings slice is read live, so toggling the
            // fallback needs no service rebuild.
            ytDlp: new YtDlpTranscriptService(() => {
                const settings = options.getSettings?.();
                return {
                    enableYtDlpFallback: settings?.enableYtDlpFallback ?? false,
                    ytDlpPath: settings?.ytDlpPath ?? 'yt-dlp',
                };
            }),
        });
    }

    /**
     * Get transcript for a video (public method for external access)
     */
    async getTranscript(
        videoId: string,
        language?: string,
        signal?: AbortSignal,
    ): Promise<{ fullText: string } | null> {
        try {
            const transcript = await this.transcriptService.getTranscript(videoId, language, signal);
            return transcript ? { fullText: transcript.fullText } : null;
        } catch (error) {
            // A cancelled run unwinds as a cancellation, not as "no transcript".
            if (error instanceof RequestAbortedError) throw error;
            logger.debug('Transcript fetch failed', 'VideoData', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    /**
     * Typed transcript fetch: success carries segments + language, failure
     * carries a machine-readable reason (restricted / private / unavailable /
     * no-captions / network) so the UI can explain what happened.
     */
    async fetchTranscriptOutcome(videoId: string, language?: string, signal?: AbortSignal): Promise<TranscriptOutcome> {
        return this.transcriptService.fetchTranscriptOutcome(videoId, language, signal);
    }

    /**
     * Delete every persisted transcript. Intended for an explicit settings
     * action — not for plugin unload, which would defeat the cache's purpose.
     */
    async clearTranscriptCache(): Promise<void> {
        await this.diskCache?.clear();
    }

    /**
     * Extract video ID from YouTube URL
     */
    extractVideoId(url: string): string | null {
        return ValidationUtils.extractVideoId(url);
    }

    /**
     * Get video metadata and description
     *
     * Optional run `signal` — a cancelled run stops at the next network
     * boundary instead of finishing the fetch.
     */
    async getVideoData(videoId: string, signal?: AbortSignal): Promise<VideoData> {
        if (!videoId) {
            throw new Error('Video ID is required');
        }
        assertNotAborted(signal);

        const cacheKey = this.getCacheKey('video-data', videoId);
        const cached = this.cache?.get<VideoData>(cacheKey);
        if (cached) {
            return cached;
        }

        try {
            const metadata = await this.getVideoMetadata(videoId, signal);

            // Enhanced video data with optimization info
            const result: EnhancedVideoData = {
                title: metadata.title ?? 'Unknown Title',
                description: metadata.description ?? 'No description available',
                duration: metadata.duration,
                thumbnail: metadata.thumbnail,
                channelName: metadata.channelName,
                publishedAt: metadata.publishedAt,
            };

            // Cache a copy, never the handed-out object: the caller owns `result`
            // and is free to mutate it.
            this.cache?.set(cacheKey, { ...result }, this.metadataTTL);
            return result;
        } catch (error) {
            // A cancelled run unwinds as a cancellation, not as a friendly error.
            if (error instanceof RequestAbortedError) throw error;
            throw new Error(`Failed to fetch video data: ${(error as Error).message}`, { cause: error });
        }
    }

    /**
     * Video metadata: YouTube's oEmbed API, enriched by a watch-page scrape.
     *
     * oEmbed fails often enough (age gates return 401, private videos 403/404,
     * plain network hiccups) for it to be a single point of failure, so *every*
     * oEmbed failure falls back to the watch-page scrape. Only when both paths
     * fail is the run aborted — with the oEmbed error, which is the more
     * specific of the two.
     */
    private async getVideoMetadata(videoId: string, signal?: AbortSignal): Promise<VideoMetadata> {
        const cacheKey = this.getCacheKey('metadata', videoId);
        const cached = this.cache?.get<VideoMetadata>(cacheKey);
        if (cached) {
            return cached;
        }

        const oembed = await this.tryOembed(videoId, signal);
        if ('metadata' in oembed) {
            this.cache?.set(cacheKey, oembed.metadata, this.metadataTTL);
            return oembed.metadata;
        }

        const scraped = await this.tryScrape(videoId, signal);
        if (scraped) {
            this.cache?.set(cacheKey, scraped, this.metadataTTL);
            return scraped;
        }

        // Both paths failed — surface the more descriptive of the two errors.
        throw oembed.error instanceof Error ? oembed.error : new Error(MESSAGES.ERRORS.NETWORK_ERROR);
    }

    /** The oEmbed path; any failure but a cancellation is returned (and logged) so the caller can fall back. */
    private async tryOembed(
        videoId: string,
        signal?: AbortSignal,
    ): Promise<{ metadata: VideoMetadata } | { error: unknown }> {
        try {
            return { metadata: await this.fetchOembedMetadata(videoId, signal) };
        } catch (error) {
            if (error instanceof RequestAbortedError) throw error;
            logger.warn('oEmbed metadata failed — falling back to the watch-page scrape', 'VideoData', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return { error };
        }
    }

    /** The watch-page fallback: metadata when the scrape found anything usable, otherwise null. */
    private async tryScrape(videoId: string, signal?: AbortSignal): Promise<VideoMetadata | null> {
        try {
            const pageData = await this.scrapeAdditionalMetadata(videoId, signal);
            if (pageData.description ?? pageData.duration ?? pageData.publishedAt ?? pageData.title) {
                return {
                    title: pageData.title ?? `YouTube Video (${videoId})`,
                    description: pageData.description,
                    duration: pageData.duration,
                    // hqdefault exists for every video (and is what oEmbed returns);
                    // maxresdefault only for 720p+ uploads — others get a grey 404 placeholder.
                    thumbnail: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
                    channelName: pageData.channelName,
                    publishedAt: pageData.publishedAt,
                };
            }
            logger.warn('Watch-page scrape returned no usable metadata', 'VideoData', { videoId });
        } catch (error) {
            if (error instanceof RequestAbortedError) throw error;
            logger.warn('Metadata scrape failed', 'VideoData', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
        return null;
    }

    /**
     * Fetch metadata from YouTube's oEmbed API, enriched with whatever the
     * watch-page scrape adds (description, duration, publish date).
     */
    private async fetchOembedMetadata(videoId: string, signal?: AbortSignal): Promise<VideoMetadata> {
        const oembedUrl = `${API_ENDPOINTS.YOUTUBE_OEMBED}?url=https://www.youtube.com/watch?v=${videoId}&format=json`;

        try {
            const response = await this.fetchOembed(oembedUrl, signal);

            if (response.status < 200 || response.status >= 300) {
                throw oembedStatusError(videoId, response.status);
            }

            const data = response.json as { title?: string; thumbnail_url?: string; author_name?: string };

            let enhancedData: {
                title: string;
                thumbnail?: string;
                author_name?: string;
                description?: string;
                duration?: number;
                publishedAt?: string;
            } = {
                // An empty title falls back too, not only a missing one.
                title: data.title !== undefined && data.title !== '' ? data.title : 'Unknown Title',
                thumbnail: data.thumbnail_url,
                author_name: data.author_name,
            };

            // Try to get duration and description from page scraping
            const pageData = await this.scrapeAdditionalMetadata(videoId, signal);
            enhancedData = { ...enhancedData, ...pageData };

            return {
                title: enhancedData.title,
                description: enhancedData.description,
                duration: enhancedData.duration,
                thumbnail: enhancedData.thumbnail,
                channelName: enhancedData.author_name,
                publishedAt: enhancedData.publishedAt,
            };
        } catch (error) {
            // A cancelled run is a cancellation, never a timeout or network error.
            if (signal?.aborted) throw new RequestAbortedError();
            if (error instanceof RequestAbortedError) throw new RequestAbortedError();
            throw this.classifyOembedError(error);
        }
    }

    /**
     * Map an oEmbed failure to the copy the user should see. Unrecognized
     * errors pass through unchanged — `getVideoMetadata` treats every oEmbed
     * failure as a fallback trigger, so this copy only surfaces when the
     * watch-page scrape fails too.
     */
    private classifyOembedError(error: unknown): Error {
        if (error instanceof RequestTimedOutError) {
            return new Error('Request timed out. Please check your internet connection and try again.');
        }
        if (error instanceof TypeError) {
            return new Error(MESSAGES.ERRORS.NETWORK_ERROR);
        }
        if (error instanceof Error && error.message.includes('JSON')) {
            return new Error('Failed to parse YouTube response. The service may be temporarily unavailable.');
        }
        return error instanceof Error ? error : new Error(String(error));
    }

    /**
     * GET `oembedUrl` under the shared 15s YouTube deadline. Uses Obsidian's
     * CORS-free `requestUrl` (desktop main process): renderer `fetch` is bound
     * by CORS and Electron's network stack, where YouTube requests can stall
     * until the deadline even while the system network is healthy. A cancelled
     * run aborts the request too, not just the timer.
     */
    private async fetchOembed(oembedUrl: string, signal?: AbortSignal) {
        return withTimeout(requestUrl({ url: oembedUrl, method: 'GET' }), YOUTUBE_REQUEST_TIMEOUT_MS, signal);
    }

    /**
     * Scrape additional metadata from YouTube page via the shared, proxy-free parser.
     *
     * Returns an empty object when the page cannot be fetched or parsed —
     * callers decide whether that is fatal. Abort errors are never swallowed.
     */
    private async scrapeAdditionalMetadata(
        videoId: string,
        signal?: AbortSignal,
    ): Promise<{
        title?: string;
        description?: string;
        duration?: number;
        channelName?: string;
        publishedAt?: string;
    }> {
        try {
            const html = await fetchYouTubePage(videoId, signal);
            const playerResponse = parsePlayerResponse(html);
            if (!playerResponse) return {};
            const details = extractVideoDetails(playerResponse);
            // Only the fields the page actually supplied: callers merge this over
            // other sources, and an explicit `undefined` would clobber them.
            const pageData: {
                title?: string;
                description?: string;
                duration?: number;
                channelName?: string;
                publishedAt?: string;
            } = {};
            if (details.title !== undefined) pageData.title = details.title;
            if (details.description !== undefined) pageData.description = details.description;
            if (details.duration !== undefined) pageData.duration = details.duration;
            if (details.channelName !== undefined) pageData.channelName = details.channelName;
            if (details.publishedAt !== undefined) pageData.publishedAt = details.publishedAt;
            return pageData;
        } catch (error) {
            if (error instanceof RequestAbortedError) throw error;
            logger.debug('Metadata scrape failed', 'VideoData', {
                videoId,
                error: error instanceof Error ? error.message : String(error),
            });
            return {};
        }
    }

    private getCacheKey(namespace: string, videoId: string): string {
        return `youtube-video-service:${namespace}:${videoId}`;
    }
}
