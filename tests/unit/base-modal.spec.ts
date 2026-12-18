/**
 * The shared modal family: BaseModal (classes, attributes, builders, close
 * cleanup) and ConfirmationModal (the dialog behind the settings tab's Import
 * and Reset), opened for real under the Obsidian mock.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import type { App } from 'obsidian';

import { BaseModal } from '../../src/components/common/base-modal';
import { ConfirmationModal } from '../../src/components/common/confirmation-modal';
import { MODAL_CSS_CLASSES } from '../../src/constants/styles';
import { MockApp } from '../__mocks__/obsidian';

/** The smallest concrete modal: builds one of everything BaseModal offers. */
class ProbeModal extends BaseModal {
    clicks = 0;
    header?: HTMLHeadingElement;
    message?: HTMLParagraphElement;
    primary?: HTMLButtonElement;
    secondary?: HTMLButtonElement;

    onOpen(): void {
        this.header = this.createHeader('Probe <b>title</b>');
        this.message = this.createMessage('Line one\n<img src=x onerror=alert(1)>');
        const row = this.createButtonContainer();
        this.secondary = this.createButton(row, 'Later');
        this.primary = this.createButton(row, 'Go', true, () => this.clicks++);
    }

    reassertStyling(): void {
        this.forceVisible();
    }
}

const app = () => new MockApp() as unknown as App;

async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
    document.body.innerHTML = '';
});

afterEach(() => {
    jest.useRealTimers();
    document.body.innerHTML = '';
});

describe('BaseModal', () => {
    it('marks its elements as ours from construction', () => {
        const modal = new ProbeModal(app());

        expect(modal.modalEl.classList.contains(MODAL_CSS_CLASSES.modal)).toBe(true);
        expect(modal.modalEl.getAttribute('data-plugin')).toBe('youtube-clipper');
        expect(modal.contentEl.classList.contains(MODAL_CSS_CLASSES.content)).toBe(true);
    });

    it('builds header, message and buttons with the semantic classes and no inline styling', () => {
        const modal = new ProbeModal(app());
        modal.open();

        expect(modal.header?.tagName).toBe('H2');
        expect(modal.header?.classList.contains(MODAL_CSS_CLASSES.header)).toBe(true);
        expect(modal.message?.tagName).toBe('P');
        expect(modal.message?.classList.contains(MODAL_CSS_CLASSES.message)).toBe(true);
        expect(modal.primary?.parentElement?.classList.contains(MODAL_CSS_CLASSES.buttonContainer)).toBe(true);
        expect(modal.contentEl.querySelectorAll('[style]')).toHaveLength(0);
        modal.close();
    });

    it('renders titles and messages as text, never as HTML', () => {
        const modal = new ProbeModal(app());
        modal.open();

        expect(modal.header?.textContent).toBe('Probe <b>title</b>');
        expect(modal.contentEl.querySelector('b, img')).toBeNull();
        modal.close();
    });

    it('makes buttons accessible, marks only the primary one as the call to action, and wires clicks', () => {
        const modal = new ProbeModal(app());
        modal.open();

        expect(modal.primary?.getAttribute('aria-label')).toBe('Go');
        expect(modal.primary?.getAttribute('data-plugin')).toBe('youtube-clipper');
        expect(modal.primary?.classList.contains('mod-cta')).toBe(true);
        expect(modal.secondary?.classList.contains('mod-cta')).toBe(false);
        expect(modal.secondary?.classList.contains(MODAL_CSS_CLASSES.button)).toBe(true);

        modal.primary?.click();
        modal.secondary?.click(); // no handler: must not throw
        expect(modal.clicks).toBe(1);
        modal.close();
    });

    it('empties its content and drops its markers on close, exactly once', () => {
        const modal = new ProbeModal(app());
        modal.open();
        modal.close();

        expect(modal.contentEl.childElementCount).toBe(0);
        expect(modal.modalEl.classList.contains(MODAL_CSS_CLASSES.modal)).toBe(false);
        expect(modal.modalEl.hasAttribute('data-plugin')).toBe(false);
        expect(document.querySelector('.modal-container')).toBeNull();

        // A second close is a no-op, not a crash or a second cleanup.
        modal.contentEl.createEl('span', { text: 'late content' });
        modal.close();
        expect(modal.contentEl.textContent).toBe('late content');
    });

    it('re-asserts its styling after the repaint delay when forced visible', () => {
        jest.useFakeTimers();
        const modal = new ProbeModal(app());
        modal.modalEl.classList.remove(MODAL_CSS_CLASSES.modal);

        modal.reassertStyling();
        expect(modal.modalEl.classList.contains(MODAL_CSS_CLASSES.modal)).toBe(false);
        jest.runAllTimers();
        expect(modal.modalEl.classList.contains(MODAL_CSS_CLASSES.modal)).toBe(true);
    });
});

describe('ConfirmationModal', () => {
    function open(options: Partial<ConstructorParameters<typeof ConfirmationModal>[1]> = {}) {
        const modal = new ConfirmationModal(app(), { title: 'Import', message: 'Overwrite <i>all</i>?', ...options });
        const answer = modal.openAndWait();
        const buttons = () => Array.from(modal.contentEl.querySelectorAll('button'));
        return { modal, answer, buttons };
    }

    async function settled(promise: Promise<boolean>): Promise<boolean | 'pending'> {
        return Promise.race([promise, flush().then(() => 'pending' as const)]);
    }

    it('shows the title and message as text in an accessible alert dialog', async () => {
        const { modal, answer } = open();

        expect(modal.contentEl.querySelector('h2')?.textContent).toBe('Import');
        expect(modal.contentEl.querySelector('#confirmation-modal-description')?.textContent).toBe(
            'Overwrite <i>all</i>?',
        );
        expect(modal.contentEl.querySelector('i')).toBeNull();
        expect(modal.contentEl.getAttribute('role')).toBe('alertdialog');
        expect(modal.contentEl.getAttribute('aria-labelledby')).toBe('confirmation-modal-title');
        expect(modal.contentEl.getAttribute('aria-describedby')).toBe('confirmation-modal-description');
        modal.close();
        await answer;
    });

    it('puts Confirm first by default and last for a dangerous action, with default labels', async () => {
        const safe = open();
        expect(safe.buttons().map(b => b.textContent)).toEqual(['Confirm', 'Cancel']);
        safe.modal.close();
        await safe.answer;

        const danger = open({ isDangerous: true, confirmText: 'Reset', cancelText: 'Keep' });
        expect(danger.buttons().map(b => b.getAttribute('aria-label'))).toEqual(['Cancel: Keep', 'Confirm: Reset']);
        danger.modal.close();
        await danger.answer;
    });

    it.each([
        ['the Confirm button', true],
        ['the Cancel button', false],
    ])('resolves from %s and closes', async (_label, confirm) => {
        const { modal, answer, buttons } = open();
        buttons()
            .find(b => b.getAttribute('aria-label')?.startsWith(confirm ? 'Confirm:' : 'Cancel:'))
            ?.click();

        await expect(answer).resolves.toBe(confirm);
        expect(modal.getResult()).toBe(confirm);
        expect(document.querySelector('.modal-container')).toBeNull();
    });

    it.each([
        ['Enter', true],
        ['Escape', false],
    ])('resolves from the %s key', async (key, confirm) => {
        const { modal, answer } = open();
        (modal.scope as unknown as { trigger: (mods: string[], key: string) => unknown }).trigger([], key);

        await expect(answer).resolves.toBe(confirm);
    });

    it('treats closing the dialog without an answer (the ✕) as Cancel, never leaving the caller hanging', async () => {
        const { modal, answer } = open();
        modal.close();

        expect(await settled(answer)).toBe(false);
    });

    it('focuses Confirm shortly after opening', async () => {
        jest.useFakeTimers();
        const { modal, answer } = open();
        const confirm = modal.contentEl.querySelector<HTMLButtonElement>('button[aria-label^="Confirm:"]');

        jest.advanceTimersByTime(50);
        expect(document.activeElement).toBe(confirm);
        modal.close();
        jest.useRealTimers();
        await answer;
    });
});
