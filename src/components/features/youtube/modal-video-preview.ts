import { requestUrl } from 'obsidian';
import { errorMessage, logger } from '../../../services/logger';
import { ModalTimers } from './modal-timers';
import { withTimeout } from './youtube-modal-utils';

/** The parts of a YouTube oEmbed answer the preview renders. */
interface PreviewMetadata {
    title?: string;
    author_name?: string;
}

/**
 * Thumbnail + title/channel preview under the URL field.
 *
 * The thumbnail is a local, cheap image so it tracks the keystrokes; the
 * oEmbed lookup is debounced, token-guarded and time-capped so a slow
 * answer for an earlier video can never overwrite the current preview.
 */
export class VideoPreview {
    /** One oEmbed lookup per pause in typing — never one per keystroke. */
    private static readonly DEBOUNCE_MS = 400;
    /** A preview request that hangs must not pin the modal's network stack. */
    private static readonly TIMEOUT_MS = 10000;

    private container?: HTMLDivElement;
    private thumbnailEl?: HTMLImageElement;
    private titleEl?: HTMLDivElement;
    private channelEl?: HTMLSpanElement;
    private durationEl?: HTMLSpanElement;
    private debounceTimer?: number;
    /** Monotonic id of the newest preview request; only it may render. */
    private requestSeq = 0;
    /** Video whose preview is currently on screen (skips a redundant refetch). */
    private renderedVideoId = '';

    constructor(private readonly timers: ModalTimers) {}

    render(parent: HTMLElement): void {
        this.container = parent.createDiv('ytc-video-preview');
        const previewContent = this.container.createDiv('ytc-video-preview-content');

        this.thumbnailEl = previewContent.createEl('img', { cls: 'ytc-video-preview-thumb' });
        this.thumbnailEl.alt = 'Video thumbnail';

        const metaContainer = previewContent.createDiv('ytc-video-preview-meta');
        this.titleEl = metaContainer.createDiv('ytc-video-preview-title');

        const metaRow = metaContainer.createDiv('ytc-video-preview-meta-row');
        this.channelEl = metaRow.createSpan();
        this.durationEl = metaRow.createSpan();
    }

    show(videoId: string): void {
        if (!this.container || !this.thumbnailEl) return;

        this.container.classList.add('is-visible');

        // Clear placeholder state
        this.thumbnailEl.src = '';
        if (this.titleEl) this.titleEl.textContent = '';
        if (this.channelEl) this.channelEl.textContent = '';
        if (this.durationEl) this.durationEl.textContent = '';

        this.thumbnailEl.src = `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;

        this.timers.cancelLater(this.debounceTimer);
        const token = ++this.requestSeq;
        this.debounceTimer = this.timers.later(() => {
            this.debounceTimer = undefined;
            if (token !== this.requestSeq) return; // superseded while waiting
            void this.load(videoId);
        }, VideoPreview.DEBOUNCE_MS);
    }

    hide(): void {
        this.renderedVideoId = '';
        this.container?.classList.remove('is-visible');
    }

    /**
     * Fetch the preview metadata over Obsidian's CORS-free `requestUrl`.
     * Never throws; a failure just leaves the thumbnail-only preview.
     */
    private async load(videoId: string): Promise<void> {
        if (this.renderedVideoId === videoId) return; // already on screen

        const token = this.requestSeq;
        const isCurrent = () => token === this.requestSeq;

        try {
            const response = await withTimeout(
                requestUrl({
                    url: `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`,
                    method: 'GET',
                    throw: false,
                }),
                VideoPreview.TIMEOUT_MS,
            );

            // A newer keystroke owns the preview now — drop this stale answer.
            if (!isCurrent()) return;

            if (response.status === 200) {
                this.renderMetadata(videoId, response.json as PreviewMetadata);
            } else {
                this.renderFallback(videoId);
            }
        } catch (error) {
            logger.debug('Preview metadata unavailable — showing the plain preview', 'Modal', {
                videoId,
                error: errorMessage(error),
            });
            if (isCurrent()) this.renderFallback(videoId);
        }
    }

    /** Fill in title + channel once the oEmbed answer is in. */
    private renderMetadata(videoId: string, data: PreviewMetadata): void {
        this.renderedVideoId = videoId;
        if (this.titleEl) this.titleEl.textContent = data.title ?? 'Unknown Title';
        if (this.channelEl) this.channelEl.textContent = data.author_name ?? '';
        if (this.durationEl) this.durationEl.textContent = '';
    }

    /** No metadata (bad status / request failure) — keep the thumbnail, say why. */
    private renderFallback(videoId: string): void {
        this.renderedVideoId = videoId;
        if (this.titleEl) this.titleEl.textContent = 'YouTube video';
    }
}
