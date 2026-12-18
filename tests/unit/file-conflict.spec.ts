/**
 * Saving over an existing note, end to end through the REAL FileConflictModal.
 *
 * `obsidian-file.spec.ts` scripts the conflict decision with a stub; this spec
 * leaves the dialog in place, so what is tested is what a user sees: the
 * dialog opens on a clash, names the existing note, and each of its buttons —
 * or dismissing it — leads to the right vault contents.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import type { App } from 'obsidian';

import { ObsidianFileService } from '../../src/obsidian-file';
import { FileConflictModal } from '../../src/components/common/file-conflict-modal';
import { MockApp } from '../__mocks__/obsidian';

const TODAY = new Date().toISOString().split('T')[0];
const EXISTING = `YouTube/Notes/${TODAY}/Test Video Title.md`;

/** Let saveToFile reach the dialog (or finish). */
async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

function dialog(): HTMLElement | null {
    return document.querySelector('.modal-container .modal');
}

function button(label: string): HTMLButtonElement {
    const found = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal button')).find(
        b => b.textContent === label,
    );
    if (!found) throw new Error(`No "${label}" button in the dialog`);
    return found;
}

/** Seed an existing note, start a save over it, and wait for the dialog. */
async function saveOverExisting(): Promise<{ app: MockApp; save: Promise<string> }> {
    const app = new MockApp();
    app.vault.store.seed(EXISTING, 'old content');
    const save = new ObsidianFileService(app as unknown as App).saveToFile(
        'Test Video Title',
        'new content',
        'YouTube/Notes',
    );
    await flush();
    return { app, save };
}

beforeEach(() => {
    document.body.innerHTML = '';
});

afterEach(() => {
    document.body.innerHTML = '';
});

describe('saving over an existing note (real conflict dialog)', () => {
    it('does not prompt when nothing is in the way', async () => {
        const app = new MockApp();
        const path = await new ObsidianFileService(app as unknown as App).saveToFile('Fresh', 'x', 'YouTube/Notes');
        expect(path).toBe(`YouTube/Notes/${TODAY}/Fresh.md`);
        expect(dialog()).toBeNull();
    });

    it('opens a dialog that names the existing note and offers three choices', async () => {
        const { save } = await saveOverExisting();

        expect(dialog()).not.toBeNull();
        expect(dialog()?.textContent).toContain('Note Already Exists');
        expect(dialog()?.textContent).toContain(EXISTING);
        expect(['Cancel', 'Save as Numbered Copy', 'Overwrite Existing'].map(l => button(l).textContent)).toEqual([
            'Cancel',
            'Save as Numbered Copy',
            'Overwrite Existing',
        ]);

        button('Cancel').click();
        await expect(save).rejects.toThrow('Save cancelled by user');
    });

    it('"Overwrite Existing" replaces the note in place', async () => {
        const { app, save } = await saveOverExisting();
        button('Overwrite Existing').click();

        await expect(save).resolves.toBe(EXISTING);
        expect(app.vault.store.readFile(EXISTING)).toBe('new content');
        expect(app.vault.store.allFilePaths()).toEqual([EXISTING]);
        expect(dialog()).toBeNull();
    });

    it('"Save as Numbered Copy" keeps the original and writes a sibling', async () => {
        const { app, save } = await saveOverExisting();
        button('Save as Numbered Copy').click();

        const copy = `YouTube/Notes/${TODAY}/Test Video Title (1).md`;
        await expect(save).resolves.toBe(copy);
        expect(app.vault.store.readFile(EXISTING)).toBe('old content');
        expect(app.vault.store.readFile(copy)).toBe('new content');
    });

    it('"Cancel" leaves the vault untouched', async () => {
        const { app, save } = await saveOverExisting();
        button('Cancel').click();

        await expect(save).rejects.toThrow('Failed to save file: Save cancelled by user');
        expect(app.vault.store.readFile(EXISTING)).toBe('old content');
        expect(app.vault.store.allFilePaths()).toEqual([EXISTING]);
    });

    it('dismissing the dialog (Escape / ✕) counts as Cancel, never as a silent overwrite', async () => {
        // Escape and the ✕ both call Modal.close() with no button decision; capture
        // the live dialog so the spec can do exactly that.
        let live: FileConflictModal | undefined;
        const original = FileConflictModal.prototype.openAndWait;
        const spy = jest.spyOn(FileConflictModal.prototype, 'openAndWait').mockImplementation(function (
            this: FileConflictModal,
        ) {
            live = this;
            return original.call(this);
        });

        const { app, save } = await saveOverExisting();
        expect(live).toBeDefined();
        live?.close();

        await expect(save).rejects.toThrow('Save cancelled by user');
        expect(app.vault.store.readFile(EXISTING)).toBe('old content');
        expect(dialog()).toBeNull();
        spy.mockRestore();
    });
});
