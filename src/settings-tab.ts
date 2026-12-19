import { SecureConfigService } from './secure-config';
import { DEFAULT_SETTINGS } from './constants/defaults';
import { API_KEY_FIELDS, ValidationUtils } from './validation';
import { YouTubePluginSettings } from './types';
import { App, Plugin, PluginSettingTab, requireApiVersion, Setting } from 'obsidian';
import { handleError } from './services/error-handler';
import { asyncListener } from './dom';
import { createAdvancedSection } from './settings/advanced-section';
import { createAPISection } from './settings/api-keys-section';
import { exportSettings, importSettings, resetToDefaults } from './settings/import-export';
import { PromptEditors } from './settings/prompt-editors';
import { CSS_PREFIX, createCollapsibleSection, SectionStates, SettingsHost } from './settings/shared';

interface PluginWithSettings extends Plugin {
    settings: YouTubePluginSettings;
}

// Derived from the single source of truth — never hand-edit a default here.
const DEFAULT_OUTPUT_PATH = DEFAULT_SETTINGS.outputPath;

export interface SettingsTabOptions {
    plugin: PluginWithSettings;
    onSettingsChange: (settings: YouTubePluginSettings) => Promise<void>;
}

/**
 * The plugin's settings tab. It owns the live settings, validation banner and
 * persistence; the API-key, prompt, advanced and import/export parts live in
 * `src/settings/` and talk back through {@link SettingsHost}.
 */
export class YouTubeSettingsTab extends PluginSettingTab {
    private settings: YouTubePluginSettings;
    private validationErrors: string[] = [];
    private validationWarnings: string[] = [];
    private secureConfig: SecureConfigService;
    private readonly sectionStates: SectionStates;
    private readonly promptEditors: PromptEditors;
    private readonly host: SettingsHost;
    /** Live validation banner, updated in place instead of rebuilding the tab. */
    private validationBox?: HTMLElement;

    constructor(
        app: App,
        private options: SettingsTabOptions,
    ) {
        super(app, options.plugin);
        this.settings = { ...options.plugin.settings };
        this.secureConfig = new SecureConfigService(this.settings);
        this.sectionStates = new SectionStates(app);
        this.host = this.createHost();
        this.promptEditors = new PromptEditors(this.host);
    }

    /**
     * The handle the section modules use. `settings` and `secureConfig` are
     * getters because `display()` replaces both objects on every render.
     */
    private createHost(): SettingsHost {
        const settings = (): YouTubePluginSettings => this.settings;
        const secureConfig = (): SecureConfigService => this.secureConfig;
        return {
            app: this.app,
            get settings() {
                return settings();
            },
            get secureConfig() {
                return secureConfig();
            },
            replaceSettings: next => {
                this.settings = next;
            },
            updateSetting: (key, value) => this.updateSetting(key, value),
            persistSettings: context => this.persistSettings(context),
            commitSettings: next => this.options.onSettingsChange(next),
            createSection: (parent, title, icon) => createCollapsibleSection(parent, title, icon, this.sectionStates),
            display: () => this.display(),
        };
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass(`${CSS_PREFIX}-container`);

        this.settings = { ...this.options.plugin.settings };
        this.secureConfig = new SecureConfigService(this.settings);

        this.createHeader();

        // Persistent banner for validation errors/warnings. It survives input
        // events: feedback is patched into it in place rather than triggering a
        // full rebuild (which would drop focus mid-keystroke).
        this.validationBox = containerEl.createDiv({ cls: `${CSS_PREFIX}-validation` });
        this.renderValidationFeedback();

        // Two-column grid
        const grid = containerEl.createDiv({ cls: `${CSS_PREFIX}-grid` });

        // Left column: API Keys + prompt templates
        const left = grid.createDiv({ cls: `${CSS_PREFIX}-col` });
        createAPISection(this.host, left);
        this.promptEditors.createSection(left);

        // Right column: AI + Output + Advanced stacked
        const right = grid.createDiv({ cls: `${CSS_PREFIX}-col` });
        this.createAISection(right);
        this.createOutputSection(right);
        createAdvancedSection(this.host, right);
    }

    /**
     * Obsidian calls this when the settings tab closes. Flush anything typed in
     * the last debounce window so a quick edit is never lost.
     */
    hide(): void {
        this.promptEditors.flushAll();
    }

    // ── Header ───────────────────────────────────────────────────────────
    private headerBadge?: HTMLDivElement;

    private createHeader(): void {
        const header = this.containerEl.createDiv({ cls: `${CSS_PREFIX}-header` });

        const left = header.createDiv({ cls: `${CSS_PREFIX}-header-left` });
        left.createSpan({ text: '🎬' });
        left.createSpan({ text: 'YouTube to Note' });

        const isReady = this.validateConfiguration();
        this.headerBadge = header.createDiv({
            cls: `${CSS_PREFIX}-badge ${isReady ? 'ready' : 'setup'}`,
        });
        this.headerBadge.textContent = isReady ? 'READY' : 'SETUP';

        const actions = header.createDiv({ cls: `${CSS_PREFIX}-header-actions` });

        const manageBtn = actions.createEl('button', { cls: `${CSS_PREFIX}-header-btn` });
        manageBtn.textContent = '⚙️';
        manageBtn.title = 'Manage';
        manageBtn.addEventListener('click', (_e: MouseEvent) => {
            const dropdown = this.containerEl.createDiv({ cls: `${CSS_PREFIX}-mini-menu` });
            const exportOpt = dropdown.createDiv({ cls: `${CSS_PREFIX}-mini-menu-item`, text: '📤 Export' });
            exportOpt.addEventListener('click', () => {
                dropdown.remove();
                exportSettings(this.host);
            });
            const importOpt = dropdown.createDiv({ cls: `${CSS_PREFIX}-mini-menu-item`, text: '📥 Import' });
            importOpt.addEventListener('click', () => {
                dropdown.remove();
                importSettings(this.host);
            });
            // Anchored under the button: only the coordinates are computed here;
            // `.ytc-settings-mini-menu` positions itself from these variables.
            const rect = manageBtn.getBoundingClientRect();
            dropdown.style.setProperty('--ytc-menu-top', `${rect.bottom + 4}px`);
            dropdown.style.setProperty('--ytc-menu-right', `${window.innerWidth - rect.right}px`);
            const doc = activeDocument;
            window.setTimeout(() => {
                doc.addEventListener('click', function dismiss(ev) {
                    if (!dropdown.contains(ev.target as Node)) {
                        dropdown.remove();
                        doc.removeEventListener('click', dismiss);
                    }
                });
            }, 0);
        });

        const resetBtn = actions.createEl('button', { cls: `${CSS_PREFIX}-header-btn` });
        resetBtn.textContent = '🔄';
        resetBtn.title = 'Reset';
        resetBtn.addEventListener(
            'click',
            asyncListener(async () => resetToDefaults(this.host), 'Settings'),
        );
    }

    private updateHeaderBadge(isReady: boolean): void {
        if (this.headerBadge) {
            this.headerBadge.className = `${CSS_PREFIX}-badge ${isReady ? 'ready' : 'setup'}`;
            this.headerBadge.textContent = isReady ? 'READY' : 'SETUP';
        }
    }

    // ── AI Configuration ─────────────────────────────────────────────────
    private createAISection(parent: HTMLElement): void {
        const content = this.host.createSection(parent, 'AI', '🤖');

        this.createSlider(content, {
            label: 'Max Tokens',
            desc: 'Longest reply the AI may write. Article, Technical Analysis, 3C, Atom Notes and Full Transcript raise this automatically when they need more.',
            min: 512,
            max: 8192,
            step: 256,
            value: this.settings.defaultMaxTokens || 4096,
            key: 'defaultMaxTokens',
        });

        this.createSlider(content, {
            label: 'Temperature',
            min: 0,
            max: 1,
            step: 0.1,
            value: this.settings.defaultTemperature ?? 0.5,
            key: 'defaultTemperature',
        });

        new Setting(content)
            .setName('Performance')
            .setDesc('')
            .addDropdown(dd =>
                dd
                    .addOption('fast', '⚡ Fast')
                    .addOption('balanced', '⚖️ Balanced')
                    .addOption('quality', '✨ Quality')
                    .setValue(this.settings.performanceMode || 'balanced')
                    .onChange(async value => {
                        await this.updateSetting('performanceMode', value);
                    }),
            );
    }

    // ── Output ───────────────────────────────────────────────────────────
    private createOutputSection(parent: HTMLElement): void {
        const content = this.host.createSection(parent, 'Output', '📁');

        new Setting(content)
            .setName('Folder')
            .setDesc('')
            .addText(text =>
                text
                    .setPlaceholder(DEFAULT_OUTPUT_PATH)
                    .setValue(this.settings.outputPath || DEFAULT_OUTPUT_PATH)
                    .onChange(async value => {
                        await this.updateSetting('outputPath', value.trim() || DEFAULT_OUTPUT_PATH);
                    }),
            );

        new Setting(content)
            .setName('Include timestamp links')
            .setDesc('Add [MM:SS] links that jump straight to that moment in the video.')
            .addToggle(toggle =>
                toggle.setValue(this.settings.includeTimestamps ?? true).onChange(async value => {
                    await this.updateSetting('includeTimestamps', value);
                }),
            );
    }

    // ── Slider helper ────────────────────────────────────────────────────
    private createSlider(
        container: HTMLElement,
        opts: {
            label: string;
            desc?: string;
            min: number;
            max: number;
            step: number;
            value: number;
            key: keyof YouTubePluginSettings;
        },
    ): void {
        // Obsidian 1.16+ shows a slider's value inline; older versions get it as a label here.
        const showValue = !requireApiVersion('1.16.0');
        let valueEl: HTMLElement | undefined;
        const setting = new Setting(container)
            .setName(opts.label)
            .setDesc(opts.desc ?? '')
            .addSlider(slider =>
                slider
                    .setLimits(opts.min, opts.max, opts.step)
                    .setValue(opts.value)
                    .onChange(async v => {
                        if (valueEl) valueEl.textContent = String(v);
                        await this.updateSetting(opts.key, opts.step < 1 ? parseFloat(String(v)) : parseInt(String(v)));
                    }),
            );
        if (showValue) {
            valueEl = setting.controlEl.createSpan({ cls: 'ytc-slider-value', text: String(opts.value) });
        }
    }

    // ── Settings persistence ─────────────────────────────────────────────
    /**
     * READY/SETUP badge rule: any one provider key (not just Gemini/Groq), or
     * environment-variable mode with a usable prefix.
     */
    private validateConfiguration(): boolean {
        const hasKey = API_KEY_FIELDS.some(field => Boolean(String(this.settings[field] ?? '').trim()));
        const hasEnv =
            Boolean(this.settings.useEnvironmentVariables) &&
            Boolean(String(this.settings.environmentPrefix ?? '').trim());
        return Boolean((hasKey || hasEnv) && ValidationUtils.isValidPath(this.settings.outputPath));
    }

    private async updateSetting(key: keyof YouTubePluginSettings, value: string | boolean | number): Promise<void> {
        if (this.isApiKeyField(key) && typeof value === 'string') {
            if (value) {
                try {
                    const trimmed = this.secureConfig.setApiKey(key as import('./secure-config').ApiKeyName, value);
                    (this.settings as unknown as Record<string, unknown>)[key] = trimmed;
                } catch (error) {
                    handleError(error as Error, `API Key: ${key}`);
                    return;
                }
            } else {
                (this.settings as unknown as Record<string, unknown>)[key] = '';
            }
        } else {
            (this.settings as unknown as Record<string, unknown>)[key] = value;
        }
        await this.persistSettings(`Settings: ${key}`);
    }

    private isApiKeyField(key: keyof YouTubePluginSettings): boolean {
        return (API_KEY_FIELDS as readonly string[]).includes(key);
    }

    /**
     * Validate, then persist. Validation feedback is rendered into the live
     * banner and the header badge; the save only happens when the settings are
     * valid, so an invalid edit never reaches data.json.
     */
    private async validateAndSaveSettings(): Promise<void> {
        const validation = ValidationUtils.validateSettings(this.settings as unknown as Record<string, unknown>);
        this.validationErrors = validation.errors;
        this.validationWarnings = validation.warnings;

        if (validation.isValid) {
            await this.options.onSettingsChange(this.settings);
        }
        this.renderValidationFeedback();
    }

    /** Same as {@link validateAndSaveSettings} but user-facing failures become a Notice. */
    private async persistSettings(context: string): Promise<void> {
        try {
            await this.validateAndSaveSettings();
        } catch (error) {
            handleError(error as Error, context);
        }
    }

    /**
     * Patch the validation banner and header badge in place. Rebuilding the
     * whole tab here used to yank focus away from the control the user was
     * typing in whenever the error set flipped.
     */
    private renderValidationFeedback(): void {
        const isReady = this.validateConfiguration();
        this.updateHeaderBadge(isReady);

        const box = this.validationBox;
        if (!box) {
            return;
        }
        box.empty();

        const isEmpty = this.validationErrors.length === 0 && this.validationWarnings.length === 0;
        box.classList.toggle('is-empty', isEmpty);
        if (isEmpty) {
            return;
        }

        const render = (messages: string[], cls: string, icon: string): void => {
            messages.forEach(message => {
                const row = box.createDiv({ cls: `${CSS_PREFIX}-validation-row ${cls}` });
                row.createSpan({ cls: `${CSS_PREFIX}-validation-icon`, text: icon });
                row.createSpan({ text: message });
            });
        };
        render(this.validationErrors, 'is-error', '⚠️');
        render(this.validationWarnings, 'is-warning', 'ℹ️');
    }

    getSettings(): YouTubePluginSettings {
        return { ...this.settings };
    }

    updateSettings(newSettings: YouTubePluginSettings): void {
        this.settings = { ...newSettings };
        this.display();
    }
}
