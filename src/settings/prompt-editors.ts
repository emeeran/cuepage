import { Setting } from 'obsidian';
import { FORMAT_ORDER } from '../components/features/youtube/youtube-modal-utils';
import { handleError } from '../services/error-handler';
import { FORMAT_META } from '../templates/format-templates';
import { OutputFormat } from '../types';
import { MAX_CUSTOM_PROMPT_LENGTH } from '../validation';
import { CSS_PREFIX, SettingsHost, showToast } from './shared';

/** Delay before a keystroke in a prompt textarea is persisted to data.json. */
const PROMPT_SAVE_DEBOUNCE_MS = 500;

/**
 * The "Prompt templates" section: one textarea per output format. Edits land
 * in memory at once and reach data.json through a per-format debounce, because
 * a full data.json rewrite per keystroke is far too expensive.
 */
export class PromptEditors {
    /** Prompt values awaiting their debounced write to data.json. */
    private readonly pendingSaves = new Map<OutputFormat, string>();
    private readonly saveTimers = new Map<OutputFormat, number>();

    constructor(private readonly host: SettingsHost) {}

    createSection(parent: HTMLElement): void {
        const content = this.host.createSection(parent, 'Prompt templates', '📝');

        const help = content.createDiv({ cls: `${CSS_PREFIX}-template-help` });
        help.textContent =
            'The transcript, video metadata, and formatting rules are added automatically — ' +
            'write only the extra instructions you want for a format.';

        FORMAT_ORDER.forEach(format => this.createTemplateEditor(content, format));
    }

    /** Write every pending edit now; called when the settings tab closes. */
    flushAll(): void {
        [...this.pendingSaves.keys()].forEach(format => this.flush(format));
    }

    private createTemplateEditor(container: HTMLElement, format: OutputFormat): void {
        const meta = FORMAT_META[format];
        const override = this.host.settings.customPrompts?.[format] ?? '';

        new Setting(container)
            .setName(meta.label)
            .setDesc(meta.description)
            .addTextArea(text => {
                text.setPlaceholder('Built-in template used when empty')
                    .setValue(override)
                    .onChange(value => {
                        // In-memory first so the value is never lost, then a
                        // debounced write: this textarea fires `onChange` on
                        // every keystroke.
                        this.updateInMemory(format, value);
                        this.schedule(format, value);
                    });
                text.inputEl.addClass(`${CSS_PREFIX}-template-input`);
                text.inputEl.maxLength = MAX_CUSTOM_PROMPT_LENGTH;
                text.inputEl.addEventListener('blur', () => this.flush(format));
                return text;
            })
            .addButton(button => {
                button
                    .setButtonText('↺ Reset')
                    .setTooltip('Reset to built-in')
                    .onClick(() => void this.reset(format));
                button.buttonEl.setAttribute('aria-label', `Reset ${meta.label} to the built-in template`);
            });
    }

    private updateInMemory(format: OutputFormat, value: string): void {
        const prompts = { ...(this.host.settings.customPrompts ?? {}) };
        if (value.trim()) {
            prompts[format] = value;
        } else {
            delete prompts[format];
        }
        this.host.settings.customPrompts = prompts;
    }

    /**
     * Queue a debounced persist for one prompt template. Re-typing within the
     * window resets the timer, so a burst of keystrokes costs a single write.
     */
    private schedule(format: OutputFormat, value: string): void {
        this.pendingSaves.set(format, value);
        this.clearTimer(format);
        const timer = window.setTimeout(() => {
            this.saveTimers.delete(format);
            this.flush(format);
        }, PROMPT_SAVE_DEBOUNCE_MS);
        this.saveTimers.set(format, timer);
    }

    private clearTimer(format: OutputFormat): void {
        const timer = this.saveTimers.get(format);
        if (timer !== undefined) {
            window.clearTimeout(timer);
            this.saveTimers.delete(format);
        }
    }

    /** Write a pending prompt edit immediately (blur, close, reset). */
    private flush(format: OutputFormat): void {
        if (!this.pendingSaves.has(format)) {
            return;
        }
        this.pendingSaves.delete(format);
        this.clearTimer(format);
        void this.host.persistSettings(`Prompt template: ${format}`);
    }

    private cancel(format: OutputFormat): void {
        this.pendingSaves.delete(format);
        this.clearTimer(format);
    }

    private async reset(format: OutputFormat): Promise<void> {
        try {
            // A queued keystroke must not resurrect the value we are clearing.
            this.cancel(format);
            const prompts = { ...(this.host.settings.customPrompts ?? {}) };
            delete prompts[format];
            this.host.settings.customPrompts = prompts;
            await this.host.persistSettings(`Prompt template reset: ${format}`);
            this.host.display();
            showToast(`${FORMAT_META[format]?.label ?? format} template reset`, 'info');
        } catch (error) {
            handleError(error as Error, `Prompt template reset: ${format}`);
        }
    }
}
