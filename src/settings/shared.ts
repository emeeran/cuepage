import { App } from 'obsidian';
import { SecureConfigService } from '../secure-config';
import { YouTubePluginSettings } from '../types';
import { errorMessage, logger } from '../services/logger';

export const CSS_PREFIX = 'ytc-settings';

export type ToastType = 'success' | 'error' | 'info';

/**
 * What the section modules need from the settings tab. The tab owns the live
 * settings object and re-creates it on every `display()`, so sections read it
 * through this handle at use time instead of capturing a snapshot.
 */
export interface SettingsHost {
    readonly app: App;
    readonly settings: YouTubePluginSettings;
    readonly secureConfig: SecureConfigService;
    /** Replace the in-memory settings (import / reset). */
    replaceSettings(settings: YouTubePluginSettings): void;
    /** Set one value and persist it, with validation feedback. */
    updateSetting(key: keyof YouTubePluginSettings, value: string | boolean | number): Promise<void>;
    /** Validate and persist the current settings; failures become a Notice. */
    persistSettings(context: string): Promise<void>;
    /** Hand settings to the plugin, bypassing the tab's validation banner. */
    commitSettings(settings: YouTubePluginSettings): Promise<void>;
    /** Collapsible section whose open state survives reloads. */
    createSection(parent: HTMLElement, title: string, icon: string): HTMLElement;
    /** Rebuild the whole tab. */
    display(): void;
}

/** Transient confirmation bubble; its look and fade live in styles.css. */
export function showToast(message: string, type: ToastType): void {
    const toast = activeDocument.body.createDiv({ cls: `${CSS_PREFIX}-toast ${type}` });
    toast.createSpan({ text: type === 'success' ? '✅' : type === 'error' ? '❌' : 'ℹ️' });
    toast.createSpan({ text: message });
    window.setTimeout(() => {
        toast.remove();
    }, 2500);
}

const SECTION_STATES_KEY = 'ytc-settings-section-states';

/**
 * Which collapsible sections are open, persisted through Obsidian's per-vault
 * local storage so the tab reopens the way the user left it.
 */
export class SectionStates {
    private readonly states = new Map<string, boolean>();

    constructor(private readonly app: App) {
        this.load();
    }

    isOpen(title: string): boolean {
        return this.states.get(title) ?? false;
    }

    set(title: string, open: boolean): void {
        this.states.set(title, open);
        this.save();
    }

    private load(): void {
        try {
            const stored: unknown = this.app.loadLocalStorage(SECTION_STATES_KEY);
            if (stored !== null && typeof stored === 'object') {
                Object.entries(stored).forEach(([k, v]) => this.states.set(k, Boolean(v)));
            }
        } catch (error) {
            logger.debug('Could not read section states — using defaults', 'Settings', { error: errorMessage(error) });
        }
    }

    private save(): void {
        try {
            const states: Record<string, boolean> = {};
            this.states.forEach((v, k) => {
                states[k] = v;
            });
            this.app.saveLocalStorage(SECTION_STATES_KEY, states);
        } catch (error) {
            logger.debug('Could not save section states', 'Settings', { error: errorMessage(error) });
        }
    }
}

/** Build a collapsible section and return its content element. */
export function createCollapsibleSection(
    parent: HTMLElement,
    title: string,
    icon: string,
    states: SectionStates,
): HTMLElement {
    const isOpen = states.isOpen(title);
    const section = parent.createDiv({ cls: `${CSS_PREFIX}-section${isOpen ? ' is-open' : ''}` });

    const header = section.createDiv({ cls: `${CSS_PREFIX}-section-header` });
    header.createSpan({ cls: `${CSS_PREFIX}-section-icon`, text: icon });
    header.createSpan({ cls: `${CSS_PREFIX}-section-title`, text: title });
    const arrow = header.createSpan({ cls: `${CSS_PREFIX}-section-arrow`, text: '▸' });

    const content = section.createDiv({ cls: `${CSS_PREFIX}-section-content` });

    header.addEventListener('click', () => {
        const open = section.classList.toggle('is-open');
        arrow.textContent = open ? '▾' : '▸';
        states.set(title, open);
    });

    return content;
}
