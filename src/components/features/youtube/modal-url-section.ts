import { ValidationUtils } from '../../../validation';
import { ModalTimers } from './modal-timers';
import { VideoPreview } from './modal-video-preview';
import { formatReadyMessage, MAX_BATCH_URLS, ParsedUrls } from './youtube-modal-utils';

export type ValidationTone = 'info' | 'success' | 'error';

/** The URL field, its Paste button, the live validation line and count hint, and the video preview. */
export class UrlSection {
    private input?: HTMLInputElement;
    private validationMessage?: HTMLDivElement;
    private countHint?: HTMLDivElement;
    private text = '';
    private readonly preview: VideoPreview;

    constructor(timers: ModalTimers) {
        this.preview = new VideoPreview(timers);
    }

    /** What the field currently holds. */
    get url(): string {
        return this.text;
    }

    /**
     * Build the section. `onEdit` fires after every keystroke (the field's
     * value is already stored); `onPaste` after a click on the Paste button.
     */
    render(parent: HTMLElement, onEdit: () => void, onPaste: () => void): void {
        const urlContainer = parent.createDiv('ytc-url-section');
        const inputWrapper = urlContainer.createDiv('ytc-input-group');

        this.input = inputWrapper.createEl('input');
        this.input.type = 'url';
        this.input.placeholder = 'Paste one or more YouTube links…';
        this.input.setAttribute('aria-label', 'YouTube URL Input');
        this.input.addEventListener('input', () => {
            this.text = this.input?.value ?? '';
            onEdit();
        });

        const pasteButton = inputWrapper.createEl('button', { cls: 'ytc-paste-btn-integrated' });
        pasteButton.textContent = '📋 Paste';
        pasteButton.setAttribute('aria-label', 'Paste URL from clipboard');
        pasteButton.title = 'Paste from clipboard';
        pasteButton.addEventListener('click', e => {
            e.preventDefault();
            onPaste();
        });

        this.preview.render(urlContainer);

        const statusRow = urlContainer.createDiv('ytc-status-row');
        this.validationMessage = statusRow.createDiv('ytc-validation-message');
        this.validationMessage.setAttribute('aria-live', 'polite');
        this.countHint = statusRow.createDiv('ytc-url-count-hint');
        this.countHint.setAttribute('aria-live', 'polite');
    }

    setUrl(url: string): void {
        this.text = url;
        if (this.input) this.input.value = url;
    }

    /** Empty the field and make it editable again. */
    reset(): void {
        this.setDisabled(false);
        this.setUrl('');
    }

    setDisabled(disabled: boolean): void {
        if (this.input) this.input.disabled = disabled;
    }

    focus(): void {
        this.input?.focus();
    }

    isFocused(): boolean {
        return activeDocument.activeElement === this.input;
    }

    /** Update the validation line, count hint and preview for what is typed. */
    refresh(parsed: ParsedUrls): void {
        this.showCountHint(parsed);

        if (this.text.trim().length === 0) {
            this.setValidationMessage('Paste a YouTube link to begin processing.', 'info');
            this.preview.hide();
            return;
        }

        if (parsed.urls.length === 0) {
            this.setValidationMessage('Enter a valid YouTube video URL.', 'error');
            this.preview.hide();
            return;
        }

        this.setValidationMessage(formatReadyMessage(parsed), parsed.droppedCount > 0 ? 'error' : 'success');

        const videoId = ValidationUtils.extractVideoId(parsed.urls[0] ?? '');
        if (videoId) this.preview.show(videoId);
    }

    /** Small live hint while typing, e.g. '🎬 3 videos detected — one at a time.' */
    showCountHint(parsed: ParsedUrls): void {
        if (!this.countHint) return;

        const parts: string[] = [];
        if (parsed.urls.length > 1) {
            parts.push(`🎬 ${parsed.urls.length} videos detected — they'll be processed one at a time.`);
        }
        if (parsed.invalidCount > 0 && this.text.trim().length > 0) {
            parts.push(`⚠️ ${parsed.invalidCount} entr${parsed.invalidCount === 1 ? 'y' : 'ies'} not recognized.`);
        }
        if (parsed.droppedCount > 0) {
            parts.push(`🚫 ${parsed.droppedCount} more over the ${MAX_BATCH_URLS}-video limit.`);
        }

        // An empty hint collapses (`.ytc-url-count-hint:empty`).
        this.countHint.textContent = parts.join(' ');
    }

    setValidationMessage(message: string, tone: ValidationTone = 'info'): void {
        if (!this.validationMessage) return;

        this.validationMessage.textContent = message;
        this.validationMessage.classList.remove(
            'ytc-validation-error',
            'ytc-validation-success',
            'ytc-validation-info',
        );
        this.validationMessage.classList.add(`ytc-validation-${tone}`);
    }
}
