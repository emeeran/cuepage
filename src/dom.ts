import { MODAL_CSS_CLASSES } from './constants/index';
import { errorMessage, logger } from './services/logger';

/**
 * DOM manipulation utilities to eliminate code duplication
 *
 * Presentation is owned by `styles.css`: the helpers below only attach the
 * semantic classes from `MODAL_CSS_CLASSES`.
 */

export class DOMUtils {
    /**
     * Create a standardized button container
     */
    static createButtonContainer(parent: HTMLElement): HTMLDivElement {
        return parent.createDiv(MODAL_CSS_CLASSES.buttonContainer);
    }

    /**
     * Create a styled button with consistent appearance
     */
    static createStyledButton(
        container: HTMLElement,
        text: string,
        isPrimary = false,
        onClick?: () => void,
    ): HTMLButtonElement {
        const button = container.createEl('button', {
            text,
            cls: isPrimary ? `${MODAL_CSS_CLASSES.button} mod-cta` : MODAL_CSS_CLASSES.button,
        });

        if (onClick) {
            button.addEventListener('click', onClick);
        }

        return button;
    }

    /**
     * Set up modal base styling for consistency
     */
    static setupModalStyling(modalEl: HTMLElement): void {
        // `display` and `z-index` come from `.ytc-modal` in styles.css.
        modalEl.addClass(MODAL_CSS_CLASSES.modal);
    }

    /**
     * Create a header element with consistent styling
     */
    static createModalHeader(parent: HTMLElement, text: string): HTMLHeadingElement {
        return parent.createEl('h2', { text, cls: MODAL_CSS_CLASSES.header });
    }

    /**
     * Create a message paragraph with consistent styling
     */
    static createModalMessage(parent: HTMLElement, text: string): HTMLParagraphElement {
        return parent.createEl('p', { text, cls: MODAL_CSS_CLASSES.message });
    }
}

/**
 * Wrap an async event handler for `addEventListener`, which ignores the promise a
 * handler returns: a rejection is logged here instead of going unhandled.
 */
export function asyncListener<E extends Event>(
    handler: (event: E) => Promise<unknown>,
    context: string,
): (event: E) => void {
    return event => {
        handler(event).catch((error: unknown) => {
            logger.error('Unhandled error in an event handler', context, { error: errorMessage(error) });
        });
    };
}
