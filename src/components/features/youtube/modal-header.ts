import { App, EventRef } from 'obsidian';
import { UserPreferencesService } from '../../../services/user-preferences-service';
import { titleIcon } from './modal-dom';
import {
    isThemeChoice,
    MODAL_THEMES,
    ModalTheme,
    ModalThemeChoice,
    resolveTheme,
    THEME_CHOICES,
} from './youtube-modal-utils';

/**
 * The modal's title row and Theme menu. Owns the theme choice (remembered via
 * UserPreferencesService) and the `css-change` subscription that lets 'auto'
 * follow Obsidian, so the modal class never touches theme state.
 */
export class ModalHeader {
    private titleEl?: HTMLHeadingElement;
    private themeSelect?: HTMLSelectElement;
    /** The Theme menu's choice, remembered across openings; 'auto' follows Obsidian. */
    private choice: ModalThemeChoice = 'auto';
    private cssChangeRef?: EventRef;

    constructor(
        private readonly app: App,
        private readonly modalEl: HTMLElement,
    ) {}

    /** Apply the remembered theme, follow Obsidian while on Auto, and build the top bar. */
    mount(parent: HTMLElement): void {
        this.modalEl?.classList.add('ytc-themed-modal');
        const saved = UserPreferencesService.getPreference('modalTheme');
        this.choice = isThemeChoice(saved) ? saved : 'auto';
        this.applyTheme(resolveTheme(this.choice));
        this.followObsidianTheme();
        this.renderTopBar(parent);
    }

    /** Replace the title text (the icon goes with it, as the headings always did). */
    setTitle(text: string): void {
        if (this.titleEl) this.titleEl.textContent = text;
    }

    /** Release the `css-change` ref — called from the modal's onClose. */
    dispose(): void {
        this.stopFollowingObsidianTheme();
    }

    private renderTopBar(parent: HTMLElement): void {
        const topBar = parent.createDiv('ytc-top-bar');

        const title = topBar.createEl('h2');
        const iconSpan = title.createSpan({ cls: 'ytc-title-icon' });
        iconSpan.appendChild(titleIcon());
        title.appendText(' YouTube to Note');
        this.titleEl = title;

        // Theme menu — Auto follows Obsidian; a picked theme is remembered for next time.
        const select = topBar.createEl('select', { cls: 'ytc-theme-select' });
        this.themeSelect = select;
        select.title = 'Theme';
        select.setAttribute('aria-label', 'Theme');
        THEME_CHOICES.forEach(({ value, label }) => {
            const option = select.createEl('option', { text: label });
            option.value = value;
        });
        select.value = this.choice;
        select.addEventListener('change', () => this.onThemePicked());
    }

    private onThemePicked(): void {
        const choice = this.themeSelect?.value;
        if (!isThemeChoice(choice)) return;
        this.choice = choice;
        UserPreferencesService.setPreference('modalTheme', choice);
        this.applyTheme(resolveTheme(choice));
    }

    /** Put `theme`'s token class on the modal (and take the others off). */
    private applyTheme(theme: ModalTheme): void {
        MODAL_THEMES.forEach(name => this.modalEl?.classList.toggle(`ytc-modal-${name}`, name === theme));
    }

    /**
     * Track Obsidian theme switches while the modal is open, as long as the Theme
     * menu is on Auto. Obsidian fires `css-change` when the theme changes.
     */
    private followObsidianTheme(): void {
        this.stopFollowingObsidianTheme();
        this.cssChangeRef = this.app.workspace.on('css-change', () => {
            if (this.choice === 'auto') this.applyTheme(resolveTheme('auto'));
        });
    }

    private stopFollowingObsidianTheme(): void {
        if (this.cssChangeRef) {
            this.app.workspace.offref(this.cssChangeRef);
            this.cssChangeRef = undefined;
        }
    }
}
