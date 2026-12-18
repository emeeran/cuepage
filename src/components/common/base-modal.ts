import { DOMUtils } from '../../dom';
import { MODAL_CSS_CLASSES, TIMEOUTS } from '../../constants/index';
import { App, Modal } from 'obsidian';

/**
 * Base modal class with shared functionality and consistent styling
 * Designed to prevent conflicts with other plugin modals
 *
 * Every visual property (including the old inline `z-index` / input padding /
 * `#ffa500` heading) lives in `styles.css` under the `ytc-modal*` classes from
 * `MODAL_CSS_CLASSES`; this class only attaches classes and attributes.
 */

export abstract class BaseModal extends Modal {
    private isDisposed = false;

    constructor(app: App) {
        super(app);
        this.setupModalStyling();
        this.setupConflictPrevention();
    }

    /**
     * Set up base modal styling for consistency
     */
    private setupModalStyling(): void {
        // Adds `ytc-modal` (see `.ytc-modal` in styles.css for display/z-index)
        DOMUtils.setupModalStyling(this.modalEl);

        // Add unique CSS class to prevent conflicts
        this.contentEl.addClass(MODAL_CSS_CLASSES.content);
    }

    /**
     * Set up conflict prevention measures
     */
    private setupConflictPrevention(): void {
        // Add unique attribute for identification
        this.modalEl.setAttribute('data-plugin', 'youtube-clipper');

        // Stacking above other plugins' overlays is owned by `.ytc-modal` in styles.css.
    }

    /**
     * Create standardized modal header with conflict prevention
     */
    protected createHeader(text: string): HTMLHeadingElement {
        // `ytc-modal-header` (theme-accent colour, sizing) is attached by DOMUtils.
        return DOMUtils.createModalHeader(this.contentEl, text);
    }

    /**
     * Create standardized modal message
     */
    protected createMessage(text: string): HTMLParagraphElement {
        return DOMUtils.createModalMessage(this.contentEl, text);
    }

    /**
     * Create standardized button container
     */
    protected createButtonContainer(): HTMLDivElement {
        return DOMUtils.createButtonContainer(this.contentEl);
    }

    /**
     * Create standardized button with conflict prevention and accessibility
     */
    protected createButton(
        container: HTMLElement,
        text: string,
        isPrimary = false,
        onClick?: () => void,
    ): HTMLButtonElement {
        const button = DOMUtils.createStyledButton(container, text, isPrimary, onClick);

        // Add unique data attribute
        button.setAttribute('data-plugin', 'youtube-clipper');

        // Accessibility: add role and aria-label
        button.setAttribute('role', 'button');
        if (!button.getAttribute('aria-label')) {
            button.setAttribute('aria-label', text);
        }

        return button;
    }

    /**
     * Force modal visibility (for stubborn modals)
     *
     * Styling is declarative now, so this only re-asserts the modal class —
     * useful when the modal is opened from inside another modal.
     */
    protected forceVisible(): void {
        setTimeout(() => {
            DOMUtils.setupModalStyling(this.modalEl);
        }, TIMEOUTS.REPAINT_DELAY);
    }

    /**
     * Clean up on close with proper disposal
     */
    onClose(): void {
        if (this.isDisposed) {
            return;
        }

        // Mark as disposed to prevent double cleanup
        this.isDisposed = true;

        // Clear content
        const { contentEl } = this;
        contentEl.empty();

        // Remove unique classes and attributes
        this.modalEl.removeClass(MODAL_CSS_CLASSES.modal);
        this.modalEl.removeAttribute('data-plugin');
    }

    /**
     * Abstract method for modal content creation
     */
    abstract onOpen(): void;
}
