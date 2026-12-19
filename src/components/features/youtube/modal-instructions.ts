/**
 * The optional "Instructions for the AI" box.
 *
 * Instructions survive across runs (so a retry or a follow-up video keeps the
 * same direction); they are only cleared explicitly, or when the user starts
 * over with a fresh video ("New"). Hidden behind a toggle until wanted, and
 * shown whenever they hold text.
 */
export class InstructionsSection {
    private toggle?: HTMLButtonElement;
    private wrapper?: HTMLDivElement;
    private textarea?: HTMLTextAreaElement;
    private clearButton?: HTMLButtonElement;
    private text = '';

    get value(): string {
        return this.text;
    }

    render(parent: HTMLElement): void {
        this.toggle = parent.createEl('button', { cls: 'ytc-instructions-toggle' });
        this.toggle.type = 'button';
        this.toggle.addEventListener('click', () => {
            this.setOpen(!this.wrapper?.classList.contains('is-visible'));
            if (this.wrapper?.classList.contains('is-visible')) this.textarea?.focus();
        });

        this.wrapper = parent.createDiv('ytc-user-instructions-wrapper');
        this.renderHeader(this.wrapper);
        this.renderTextarea(this.wrapper);
        this.setOpen(false);
        this.updateClearVisibility();
    }

    /** Show the box when asked to — or whenever it holds text. */
    setOpen(open: boolean): void {
        const show = open || this.text.trim().length > 0;
        this.wrapper?.classList.toggle('is-visible', show);
        if (this.toggle) {
            this.toggle.textContent = show ? '− Hide instructions' : '＋ Add instructions';
            this.toggle.setAttribute('aria-expanded', String(show));
        }
    }

    clear(): void {
        this.text = '';
        if (this.textarea) this.textarea.value = '';
        this.updateClearVisibility();
    }

    /** Load instructions from a previous submission (retry) and collapse the box unless it has text. */
    setText(text: string): void {
        this.text = text;
        if (this.textarea) this.textarea.value = text;
        this.updateClearVisibility();
        this.setOpen(false);
    }

    private renderHeader(wrapper: HTMLElement): void {
        const headerRow = wrapper.createDiv('ytc-user-instructions-header');

        const label = headerRow.createEl('label', { cls: 'ytc-field-label', text: 'Instructions for the AI' });
        label.htmlFor = 'ytc-user-instructions';

        this.clearButton = headerRow.createEl('button', { cls: 'ytc-clear-instructions-btn' });
        this.clearButton.type = 'button';
        this.clearButton.textContent = '✖ Clear';
        this.clearButton.title = 'Clear instructions';
        this.clearButton.setAttribute('aria-label', 'Clear user instructions');
        this.clearButton.addEventListener('click', () => this.clear());
    }

    private renderTextarea(wrapper: HTMLElement): void {
        this.textarea = wrapper.createEl('textarea', { cls: 'ytc-user-instructions-textarea' });
        this.textarea.id = 'ytc-user-instructions';
        this.textarea.placeholder = "E.g. 'Focus on the code examples', 'Highlight the debate about…'";
        this.textarea.rows = 2;
        this.textarea.setAttribute('aria-label', 'User Instructions');
        this.textarea.addEventListener('input', () => {
            this.text = this.textarea?.value ?? '';
            this.updateClearVisibility();
        });
    }

    private updateClearVisibility(): void {
        // `ytc-invisible` keeps the button's space so the header row does not jump.
        this.clearButton?.classList.toggle('ytc-invisible', !this.text.trim());
    }
}
