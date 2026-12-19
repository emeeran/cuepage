import { MESSAGES } from '../../../constants/index';
import { ModalTimers } from './modal-timers';
import { PROCESS_BUTTON, setButtonContent } from './modal-dom';

/** What the action row's buttons do. */
export interface ActionHandlers {
    onCancel: () => void;
    onCopyPath: (event: Event) => void;
    onOpen: (event: Event) => void;
    onNew: () => void;
    onProcess: (event: Event) => void;
}

/**
 * The bottom row: Cancel, the post-run buttons (Copy Path / Open / New) and
 * the primary process button. Its state methods mirror the modal's phases so
 * the class that drives a run never pokes at individual buttons.
 */
export class ActionRow {
    private processButton?: HTMLButtonElement;
    private copyPathButton?: HTMLButtonElement;
    private secondaryRow?: HTMLDivElement;
    private copyPathTimer?: number;

    constructor(private readonly timers: ModalTimers) {}

    render(parent: HTMLElement, handlers: ActionHandlers): void {
        const container = parent.createDiv('ytc-actions-row');

        const cancelBtn = container.createEl('button', { cls: 'ytc-action-btn ytc-ghost-btn' });
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => handlers.onCancel());

        container.createDiv('ytc-actions-spacer');

        this.secondaryRow = container.createDiv('ytc-secondary-actions');
        this.copyPathButton = this.createSecondary(
            this.secondaryRow,
            'ytc-secondary-btn',
            '📋',
            'Copy Path',
            'Copy Path',
        );
        this.copyPathButton.addEventListener('click', handlers.onCopyPath);
        const openButton = this.createSecondary(this.secondaryRow, 'ytc-secondary-btn', '📄', 'Open', 'Open');
        openButton.addEventListener('click', handlers.onOpen);
        const newButton = this.createSecondary(this.secondaryRow, 'ytc-primary-btn', '🔄', 'New', 'Process New');
        newButton.addEventListener('click', () => handlers.onNew());

        this.processButton = container.createEl('button', { cls: 'ytc-action-btn ytc-primary-btn' });
        setButtonContent(this.processButton, PROCESS_BUTTON.icon, PROCESS_BUTTON.label);
        this.processButton.addClass('ytc-process-btn');
        this.processButton.addClass('is-visible');
        this.processButton.title = MESSAGES.MODALS.PROCESS;
        this.processButton.addEventListener('click', handlers.onProcess);
    }

    /** True when the process button exists and can be pressed. */
    get canProcess(): boolean {
        return !!this.processButton && !this.processButton.disabled;
    }

    /** True while the post-run buttons are on screen. */
    get showingResultButtons(): boolean {
        return this.secondaryRow?.classList.contains('is-visible') === true;
    }

    setProcessDisabled(disabled: boolean): void {
        if (this.processButton) this.processButton.disabled = disabled;
    }

    clickProcess(): void {
        if (this.canProcess) this.processButton?.click();
    }

    focusProcess(): void {
        this.processButton?.focus();
    }

    /** Ready for a new run: Create note enabled and visible, post-run buttons hidden. */
    showIdle(): void {
        this.setProcess(false, PROCESS_BUTTON.icon, PROCESS_BUTTON.label);
        this.secondaryRow?.classList.remove('is-visible');
    }

    /** A run is going: the process button reads "Processing..." and is disabled. */
    showBusy(): void {
        this.setProcess(true, '⏳', 'Processing...');
        this.secondaryRow?.classList.remove('is-visible');
    }

    /** A run succeeded: swap the process button for Copy Path / Open / New. */
    showDone(): void {
        this.processButton?.classList.remove('is-visible');
        this.secondaryRow?.classList.add('is-visible');
    }

    /** "✅ Copied!" on the Copy Path button, restored after a moment. */
    flashCopied(): void {
        const button = this.copyPathButton;
        if (!button) return;
        const originalText = button.textContent;
        button.textContent = '✅ Copied!';
        this.timers.cancelLater(this.copyPathTimer);
        this.copyPathTimer = this.timers.later(() => {
            button.textContent = originalText;
        }, 1500);
    }

    private setProcess(disabled: boolean, icon: string, label: string): void {
        if (!this.processButton) return;
        this.processButton.classList.add('is-visible');
        this.processButton.disabled = disabled;
        setButtonContent(this.processButton, icon, label);
    }

    private createSecondary(
        row: HTMLElement,
        tone: string,
        icon: string,
        label: string,
        title: string,
    ): HTMLButtonElement {
        const button = row.createEl('button', { cls: `ytc-action-btn ${tone}` });
        setButtonContent(button, icon, label);
        button.title = title;
        return button;
    }
}
