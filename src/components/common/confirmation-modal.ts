import { BaseModal } from './base-modal';
import { App } from 'obsidian';

/**
 * Custom styled confirmation modal for better accessibility and UX
 * Replaces native browser confirm() with a fully accessible modal dialog
 */

export interface ConfirmationModalOptions {
    title: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
    isDangerous?: boolean; // If true, swap button positions (cancel on right)
}

/**
 * Custom confirmation modal with keyboard shortcuts (Enter to confirm, Escape to cancel)
 * and proper ARIA labels for accessibility
 */
export class ConfirmationModal extends BaseModal {
    private confirmButton?: HTMLButtonElement;
    private cancelButton?: HTMLButtonElement;
    private result: boolean = false;
    private settled = false;
    private resolver?: (value: boolean) => void;

    constructor(
        app: App,
        private options: ConfirmationModalOptions,
    ) {
        super(app);
    }

    onOpen(): void {
        this.createModalContent();
        this.setupEventHandlers();
        this.focusConfirmButton();
    }

    /**
     * Create modal content with accessible structure
     */
    private createModalContent(): void {
        // Header
        const header = this.createHeader(this.options.title);
        header.setAttribute('id', 'confirmation-modal-title');

        // Message container with aria-describedby
        const messageContainer = this.contentEl.createDiv('confirmation-message');
        messageContainer.setAttribute('id', 'confirmation-modal-description');
        messageContainer.textContent = this.options.message;

        // Buttons container (spacing comes from `.ytc-modal-button-container` in styles.css)
        const buttonContainer = this.createButtonContainer();

        const confirmText = this.options.confirmText ?? 'Confirm';
        const cancelText = this.options.cancelText ?? 'Cancel';
        const isDangerous = this.options.isDangerous ?? false;

        if (isDangerous) {
            // Swap: cancel on left, confirm on right (for destructive actions)
            this.cancelButton = this.createButton(buttonContainer, cancelText, false, () => this.handleCancel());
            this.cancelButton.setAttribute('aria-label', `Cancel: ${cancelText}`);

            this.confirmButton = this.createButton(buttonContainer, confirmText, true, () => this.handleConfirm());
            this.confirmButton.setAttribute('aria-label', `Confirm: ${confirmText}`);
        } else {
            // Default: confirm on left, cancel on right
            this.confirmButton = this.createButton(buttonContainer, confirmText, true, () => this.handleConfirm());
            this.confirmButton.setAttribute('aria-label', `Confirm: ${confirmText}`);

            this.cancelButton = this.createButton(buttonContainer, cancelText, false, () => this.handleCancel());
            this.cancelButton.setAttribute('aria-label', `Cancel: ${cancelText}`);
        }

        // Set modal content aria-labelledby and aria-describedby
        this.contentEl.setAttribute('aria-labelledby', 'confirmation-modal-title');
        this.contentEl.setAttribute('aria-describedby', 'confirmation-modal-description');
        this.contentEl.setAttribute('role', 'alertdialog');
    }

    /**
     * Set up keyboard event handlers (Enter to confirm, Escape to cancel)
     */
    private setupEventHandlers(): void {
        // Enter key: confirm
        this.scope.register([], 'Enter', () => {
            this.handleConfirm();
            return false;
        });

        // Escape key: cancel
        this.scope.register([], 'Escape', () => {
            this.handleCancel();
            return false;
        });
    }

    /**
     * Focus the confirm button by default
     */
    private focusConfirmButton(): void {
        if (this.confirmButton) {
            setTimeout(() => {
                this.confirmButton?.focus();
            }, 50);
        }
    }

    /**
     * Handle confirmation (Confirm button or Enter key)
     */
    private handleConfirm(): void {
        this.settle(true);
        this.close();
    }

    /**
     * Handle cancellation (Cancel button or Escape key)
     */
    private handleCancel(): void {
        this.settle(false);
        this.close();
    }

    /** Record the answer and resolve the waiting caller — once. */
    private settle(answer: boolean): void {
        if (this.settled) return;
        this.settled = true;
        this.result = answer;
        const resolve = this.resolver;
        this.resolver = undefined;
        resolve?.(answer);
    }

    /**
     * Closing without an answer (the ✕, a click outside, another modal taking
     * over) is a Cancel: the caller awaiting {@link openAndWait} must never be
     * left hanging.
     */
    onClose(): void {
        this.settle(false);
        super.onClose();
    }

    /**
     * Open modal and wait for user response
     * Returns promise that resolves to true if confirmed, false if cancelled
     */
    public openAndWait(): Promise<boolean> {
        return new Promise(resolve => {
            this.resolver = resolve;
            this.open();
        });
    }

    /**
     * Get the result (synchronous if already closed)
     */
    public getResult(): boolean {
        return this.result;
    }
}
