import { Notice } from 'obsidian';
import { asyncListener } from '../../../dom';
import { OutputFormat } from '../../../types';
import { FORMAT_META } from '../../../templates/format-templates';
import { formatModelNameWithMultimodal } from '../../../services/model-formatter';
import { errorMessage, logger } from '../../../services/logger';
import { UserPreferencesService } from '../../../services/user-preferences-service';
import { InstructionsSection } from './modal-instructions';
import { ModalTimers } from './modal-timers';
import { FORMAT_ORDER, ModalSubmission, pickModel, resolveModelList } from './youtube-modal-utils';

/**
 * What the options row needs from the modal's options. The modal passes its
 * own options object, so a refreshed model list written here is the one it
 * sees too.
 */
export interface ModelSource {
    providers?: string[];
    modelOptions?: Record<string, string[]>;
    fetchModelsForProvider?: (provider: string, forceRefresh?: boolean) => Promise<string[]>;
}

/** The format / provider / model a run is started with. */
export interface RunSelection {
    format: OutputFormat;
    provider?: string;
    model?: string;
}

/** The fallback list used when the plugin passes no configured providers. */
const DEFAULT_PROVIDERS = ['Google Gemini', 'OpenRouter', 'Groq', 'Ollama Cloud', 'Hugging Face', 'Ollama'];

/**
 * One row of run options — Format, Provider, Model — always visible, then the
 * optional instructions behind a small toggle.
 */
export class OptionsSection {
    readonly instructions = new InstructionsSection();
    /** The provider dropdown (public: specs read what it offers). */
    providerSelect?: HTMLSelectElement;
    private formatSelect?: HTMLSelectElement;
    private modelSelect?: HTMLSelectElement;
    private flashTimer?: number;

    constructor(
        private readonly source: ModelSource,
        private selection: RunSelection,
        private readonly timers: ModalTimers,
    ) {}

    render(parent: HTMLElement): void {
        const container = parent.createDiv('ytc-options');
        const row = container.createDiv('ytc-controls-row');

        this.renderFormat(row);
        this.renderProvider(row);
        this.renderModelCell(row);
        this.instructions.render(container);
    }

    /** Read the dropdowns (the source of truth at submit time) into the selection. */
    snapshot(): RunSelection {
        this.selection = {
            format: (this.formatSelect?.value as OutputFormat) ?? 'executive-summary',
            provider: this.providerSelect?.value,
            model: this.modelSelect?.value,
        };
        return this.selection;
    }

    /** Put a previous submission's choices back in the controls (retry). */
    applySubmission(submission: ModalSubmission): void {
        this.selection.format = submission.format;
        if (this.formatSelect) this.formatSelect.value = submission.format;
        this.instructions.setText(submission.instructions);
        if (submission.model && this.modelSelect) {
            this.modelSelect.value = submission.model;
            this.selection.model = submission.model;
        }
    }

    /** Automatically fetch models for the current provider (on open, on provider change, on refresh). */
    async refreshModels(): Promise<void> {
        const provider = this.selection.provider;
        if (!this.source.fetchModelsForProvider || !provider) return;

        try {
            const models = await this.source.fetchModelsForProvider(provider, true);
            if (models && models.length > 0) {
                const updatedOptions = { ...this.source.modelOptions, [provider]: models };
                this.source.modelOptions = updatedOptions;
                this.updateModelDropdown(updatedOptions);
            } else {
                this.updateModelDropdown(this.source.modelOptions ?? {});
            }
        } catch (error) {
            logger.warn('Model list refresh failed — keeping the current list', 'Modal', {
                provider,
                error: errorMessage(error),
            });
            this.updateModelDropdown(this.source.modelOptions ?? {});
        }
    }

    /** Update the model dropdown options based on provider selection. */
    updateModelDropdown(modelOptionsMap: Record<string, string[]>): void {
        const select = this.modelSelect;
        if (!select || !this.providerSelect) return;

        select.empty();
        select.createEl('option', { text: 'Loading models...' }).value = '';
        select.disabled = true;

        const { models, sourceInfo } = resolveModelList(modelOptionsMap, this.providerSelect.value);

        select.empty();
        if (models.length > 0) {
            const countOption = select.createEl('option', { cls: 'ytc-model-count-option' });
            countOption.value = '';
            countOption.textContent = `📋 ${models.length} models${sourceInfo}`;
            countOption.disabled = true;
        }
        models.forEach(model => {
            const option = select.createEl('option', { cls: 'ytc-model-option' });
            option.value = model;
            option.textContent = formatModelNameWithMultimodal(model);
        });
        select.disabled = false;

        const chosen = pickModel(models, this.selection.model);
        select.value = chosen;
        this.selection.model = chosen;

        if (models.length > 0) this.flash(select);
    }

    /** Brief highlight so a refreshed list is noticeable (`.ytc-model-select.is-flashing`). */
    private flash(select: HTMLSelectElement): void {
        select.classList.add('is-flashing');
        this.timers.cancelLater(this.flashTimer);
        this.flashTimer = this.timers.later(() => {
            this.modelSelect?.classList.remove('is-flashing');
        }, 300);
    }

    private renderFormat(row: HTMLElement): void {
        const select = this.createLabelledSelect(row, 'Format', 'ytc-format-select');
        this.formatSelect = select;
        FORMAT_ORDER.forEach(format => {
            const meta = FORMAT_META[format];
            const optionEl = select.createEl('option');
            optionEl.value = format;
            optionEl.textContent = meta.label;
            optionEl.title = meta.description;
        });
        select.value = this.selection.format;
        select.addEventListener('change', () => {
            this.selection.format = select.value as OutputFormat;
            UserPreferencesService.setPreference('lastFormat', this.selection.format);
        });
    }

    /**
     * Real, configured provider list (the `providers` option) — a hardcoded
     * list here used to omit Hugging Face entirely.
     */
    private renderProvider(row: HTMLElement): void {
        const select = this.createLabelledSelect(row, 'Provider', 'ytc-provider-select');
        this.providerSelect = select;
        const available = this.source.providers?.length ? this.source.providers : DEFAULT_PROVIDERS;
        available.forEach(name => {
            const el = select.createEl('option');
            el.value = name;
            el.textContent = name;
        });
        select.value = this.selection.provider ?? 'Google Gemini';
        select.addEventListener('change', () => {
            this.selection.provider = select.value;
            void this.refreshModels();
        });
    }

    /** A labelled select in its own cell of the options row. */
    private createLabelledSelect(row: HTMLElement, label: string, id: string): HTMLSelectElement {
        const cell = row.createDiv('ytc-controls-cell');
        const labelEl = cell.createEl('label', { cls: 'ytc-field-label', text: label });
        labelEl.htmlFor = id;
        const select = cell.createEl('select');
        select.id = id;
        return select;
    }

    /** Model select with its refresh and save-as-default buttons. */
    private renderModelCell(row: HTMLElement): void {
        const cell = row.createDiv('ytc-controls-cell ytc-model-cell');
        const label = cell.createEl('label', { cls: 'ytc-field-label', text: 'Model' });
        label.htmlFor = 'ytc-model-select';

        const group = cell.createDiv('ytc-model-input-group');
        const select = group.createEl('select', { cls: 'ytc-model-select' });
        this.modelSelect = select;
        select.id = 'ytc-model-select';
        select.addEventListener('change', () => {
            this.selection.model = select.value;
        });

        this.renderRefreshButton(group);
        this.renderStarButton(group);
    }

    private renderRefreshButton(group: HTMLElement): void {
        const refreshBtn = group.createEl('button', { cls: 'ytc-icon-btn', text: '↻' });
        refreshBtn.type = 'button';
        refreshBtn.title = 'Refresh the model list';
        refreshBtn.setAttribute('aria-label', 'Refresh Models');
        refreshBtn.addEventListener(
            'click',
            asyncListener(async e => {
                e.stopPropagation();
                refreshBtn.textContent = '⏳';
                await this.refreshModels();
                refreshBtn.textContent = '↻';
            }, 'Modal'),
        );
    }

    private renderStarButton(group: HTMLElement): void {
        const starBtn = group.createEl('button', { cls: 'ytc-icon-btn', text: '☆' });
        starBtn.type = 'button';
        starBtn.title = 'Use this model by default';
        starBtn.setAttribute('aria-label', 'Save as Default Preference');
        starBtn.addEventListener('click', e => {
            e.stopPropagation();
            if (this.selection.model) {
                UserPreferencesService.setPreference('preferredModel', this.selection.model);
                new Notice('⭐ Model saved as default!');
            }
        });
    }
}
