/**
 * YouTubeUrlModal, opened for real under the Obsidian mock.
 *
 * Possible since the mock gained Obsidian's DOM helpers (obsidian-dom.ts), a
 * recording `Scope`, prototype `onOpen`/`onClose`, and a workspace event hub.
 * The specs drive the modal the way a user does: type into the URL box, click
 * buttons, press the bound keys via `scope.trigger`, switch Obsidian's theme.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { YouTubeUrlModal, YouTubeUrlModalOptions } from '../../src/components/features/youtube/youtube-url-modal';
import { MockApp, MockScope, getNoticeMessages, requestUrl, resetNoticeCalls } from '../__mocks__/obsidian';
import type { ProcessingOptions, ProcessingResult } from '../../src/types';

const URL_A = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const URL_B = 'https://www.youtube.com/watch?v=9bZkp7q19f0';
const NOTE_A = 'YouTube/Notes/2026-12-17/Video A.md';

type OnProcess = YouTubeUrlModalOptions['onProcess'];

interface Harness {
    modal: YouTubeUrlModal;
    app: MockApp;
    scope: MockScope;
    onProcess: jest.Mock<OnProcess>;
    onOpenFile: jest.Mock<(path: string) => Promise<void>>;
    onModalClosed: jest.Mock<() => void>;
    el: HTMLElement;
}

const opened: YouTubeUrlModal[] = [];

function openModal(
    onProcessImpl: OnProcess = async () => ({ success: true, filePath: NOTE_A }),
    extra: Partial<YouTubeUrlModalOptions> = {},
): Harness {
    const app = new MockApp();
    const onProcess = jest.fn<OnProcess>(onProcessImpl);
    const onOpenFile = jest.fn<(path: string) => Promise<void>>(async () => undefined);
    const onModalClosed = jest.fn<() => void>();
    const modal = new YouTubeUrlModal(app as never, { onProcess, onOpenFile, onModalClosed, ...extra });
    modal.open();
    opened.push(modal);
    const scope = (modal as unknown as { scope: MockScope }).scope;
    return { modal, app, scope, onProcess, onOpenFile, onModalClosed, el: modal.contentEl };
}

/** Let the async click → onProcess → render chain run to completion. */
async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

function urlInput(h: Harness): HTMLInputElement {
    const input = h.el.querySelector<HTMLInputElement>('input[type="url"]');
    if (!input) throw new Error('URL input not rendered');
    return input;
}

function type(h: Harness, value: string): void {
    const input = urlInput(h);
    input.value = value;
    input.dispatchEvent(new Event('input'));
}

function processButton(h: Harness): HTMLButtonElement {
    const button = h.el.querySelector<HTMLButtonElement>('.ytc-process-btn');
    if (!button) throw new Error('Process button not rendered');
    return button;
}

function themeSelect(h: Harness): HTMLSelectElement {
    const select = h.el.querySelector<HTMLSelectElement>('.ytc-theme-select');
    if (!select) throw new Error('Theme menu not rendered');
    return select;
}

function pickTheme(h: Harness, value: string): void {
    const select = themeSelect(h);
    select.value = value;
    select.dispatchEvent(new Event('change'));
}

/** The one `ytc-modal-<theme>` class the modal wears. */
function themeOf(h: Harness): string[] {
    return [...h.modal.modalEl.classList].filter(c => /^ytc-modal-(light|grey|dark|dark-teal)$/.test(c));
}

beforeEach(() => {
    resetNoticeCalls();
    localStorage.clear();
    document.body.className = '';
    // The video preview fetches oEmbed metadata; keep it off the network.
    (requestUrl as jest.Mock).mockReset();
    (requestUrl as jest.Mock).mockImplementation(async () => ({ json: { title: 'Video A', author_name: 'Chan' } }));
});

afterEach(() => {
    // The modal is single-instance; close everything so the next spec can open one.
    while (opened.length) opened.pop()?.close();
    document.body.className = '';
});

describe('YouTubeUrlModal — opening', () => {
    it('renders the URL input and a disabled Process button for an empty modal', () => {
        const h = openModal();
        expect(urlInput(h)).toBeTruthy();
        expect(processButton(h).disabled).toBe(true);
    });

    it('prefills initialUrl and enables Process', () => {
        const h = openModal(undefined, { initialUrl: URL_A });
        expect(urlInput(h).value).toBe(URL_A);
        expect(processButton(h).disabled).toBe(false);
    });

    it('refuses a second concurrent modal with a Notice instead of stacking', async () => {
        const first = openModal();
        openModal();
        await settle();
        expect(getNoticeMessages().some(m => m.includes('already open'))).toBe(true);
        expect(document.body.contains(first.modal.containerEl)).toBe(true);
    });

    it('releases the single-modal slot on close', () => {
        const h = openModal();
        h.modal.close();
        opened.pop();
        expect(h.onModalClosed).toHaveBeenCalledTimes(1);
    });
});

describe('YouTubeUrlModal — theme', () => {
    it("opens on Auto in Obsidian's dark theme", () => {
        document.body.classList.add('theme-dark');
        const h = openModal();
        expect(themeOf(h)).toEqual(['ytc-modal-dark']);
        expect(themeSelect(h).value).toBe('auto');
    });

    it("opens on Auto in Obsidian's light theme", () => {
        document.body.classList.add('theme-light');
        const h = openModal();
        expect(themeOf(h)).toEqual(['ytc-modal-light']);
    });

    it('offers Auto, Light, Grey, Dark and Dark teal', () => {
        const h = openModal();
        const options = [...themeSelect(h).options].map(o => [o.value, o.textContent]);
        expect(options).toEqual([
            ['auto', 'Auto'],
            ['light', 'Light'],
            ['grey', 'Grey'],
            ['dark', 'Dark'],
            ['dark-teal', 'Dark teal'],
        ]);
    });

    it.each(['grey', 'dark-teal', 'light', 'dark'])('wears exactly one theme class after picking %s', value => {
        const h = openModal();
        pickTheme(h, value);
        expect(themeOf(h)).toEqual([`ytc-modal-${value}`]);
    });

    it('follows an Obsidian theme switch while on Auto', () => {
        document.body.classList.add('theme-light');
        const h = openModal();

        document.body.classList.replace('theme-light', 'theme-dark');
        h.app.workspace.trigger('css-change');

        expect(themeOf(h)).toEqual(['ytc-modal-dark']);
    });

    it('keeps a picked theme when Obsidian switches', () => {
        document.body.classList.add('theme-light');
        const h = openModal();
        pickTheme(h, 'dark-teal');

        document.body.classList.replace('theme-light', 'theme-dark');
        h.app.workspace.trigger('css-change');

        expect(themeOf(h)).toEqual(['ytc-modal-dark-teal']);
    });

    it('remembers the picked theme the next time the modal opens', () => {
        const first = openModal();
        pickTheme(first, 'grey');
        first.modal.close();
        opened.pop();

        const second = openModal();
        expect(themeSelect(second).value).toBe('grey');
        expect(themeOf(second)).toEqual(['ytc-modal-grey']);
    });

    it('falls back to Auto when the stored theme is not one it knows', () => {
        localStorage.setItem('test-vault-yt-clipper-user-preferences', JSON.stringify({ modalTheme: 'neon' }));
        document.body.classList.add('theme-dark');
        const h = openModal();
        expect(themeSelect(h).value).toBe('auto');
        expect(themeOf(h)).toEqual(['ytc-modal-dark']);
    });

    it('unsubscribes from css-change on close', () => {
        const h = openModal();
        expect(h.app.workspace.listenerCount('css-change')).toBe(1);
        h.modal.close();
        opened.pop();
        expect(h.app.workspace.listenerCount('css-change')).toBe(0);
    });
});

describe('YouTubeUrlModal — keyboard', () => {
    it('binds every modifier shortcut to Mod (Cmd on macOS), never a literal Ctrl', () => {
        const h = openModal();
        const modifierBindings = h.scope.keys.filter(k => k.modifiers.length > 0);
        expect(modifierBindings.length).toBeGreaterThanOrEqual(4);
        for (const binding of modifierBindings) {
            expect(binding.modifiers).toContain('Mod');
            expect(binding.modifiers).not.toContain('Ctrl');
        }
    });

    it('Mod+Enter starts processing', async () => {
        const h = openModal();
        type(h, URL_A);

        expect(h.scope.trigger(['Mod'], 'Enter')).toBe(false);
        await settle();

        expect(h.onProcess).toHaveBeenCalledWith(URL_A, expect.anything());
    });

    it('plain Enter inside the instructions textarea keeps its newline meaning', async () => {
        const h = openModal();
        type(h, URL_A);
        const textarea = h.el.querySelector('textarea');
        expect(textarea).toBeTruthy();
        textarea?.focus();

        expect(h.scope.trigger([], 'Enter')).toBe(true); // not handled → newline goes through
        await settle();
        expect(h.onProcess).not.toHaveBeenCalled();
    });

    it('Escape closes the modal', () => {
        const h = openModal();
        h.scope.trigger([], 'Escape');
        opened.pop();
        expect(document.body.contains(h.modal.containerEl)).toBe(false);
    });
});

describe('YouTubeUrlModal — processing', () => {
    it('processes a typed URL and offers the saved note', async () => {
        const h = openModal();
        type(h, URL_A);
        processButton(h).click();
        await settle();

        expect(h.onProcess).toHaveBeenCalledTimes(1);
        const [url, options] = h.onProcess.mock.calls[0] as [string, ProcessingOptions];
        expect(url).toBe(URL_A);
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(h.el.textContent).toContain('Video Processed Successfully');

        h.scope.trigger(['Mod'], 'o');
        await settle();
        expect(h.onOpenFile).toHaveBeenCalledWith(NOTE_A);
    });

    it('shows the failure and keeps partial successes clickable in a batch', async () => {
        const h = openModal(async url =>
            url === URL_A ? { success: true, filePath: NOTE_A } : { success: false, error: 'quota exhausted' },
        );
        type(h, `${URL_A} ${URL_B}`); // an <input type=url> strips newlines; paste joins with spaces
        processButton(h).click();
        await settle();

        expect(h.onProcess).toHaveBeenCalledTimes(2);
        expect(h.el.textContent).toContain('quota exhausted');

        const link = h.el.querySelector<HTMLAnchorElement>(`a[title="${NOTE_A}"]`);
        expect(link).toBeTruthy();
        link?.click();
        await settle();
        expect(h.onOpenFile).toHaveBeenCalledWith(NOTE_A);
    });

    it('aborts the in-flight run when the modal closes', async () => {
        let seen: AbortSignal | undefined;
        const h = openModal(
            (_url, options) =>
                new Promise<ProcessingResult>(resolve => {
                    seen = options?.signal;
                    options?.signal?.addEventListener('abort', () =>
                        resolve({ success: false, error: 'Processing cancelled' }),
                    );
                }),
        );
        type(h, URL_A);
        processButton(h).click();
        await settle();
        expect(seen?.aborted).toBe(false);

        h.modal.close();
        opened.pop();
        await settle();

        expect(seen?.aborted).toBe(true);
    });

    it('reports a cancelled run without an error Notice', async () => {
        const controllerOf = (opts?: ProcessingOptions) => opts?.signal;
        const h = openModal(
            (_url, options) =>
                new Promise<ProcessingResult>(resolve => {
                    controllerOf(options)?.addEventListener('abort', () =>
                        resolve({ success: false, error: 'Processing cancelled' }),
                    );
                }),
        );
        type(h, URL_A);
        processButton(h).click();
        await settle();

        // Abort without closing, as the pipeline does on plugin unload.
        (h.modal as unknown as { abortController: AbortController }).abortController.abort();
        await settle();

        expect(h.el.textContent).toContain('Processing cancelled');
        expect(getNoticeMessages().some(m => m.startsWith('❌'))).toBe(false);
    });
});

describe('YouTubeUrlModal — styling hooks (classes, not inline styles)', () => {
    function progressFill(h: Harness): HTMLElement {
        const fill = h.el.querySelector<HTMLElement>('.ytc-progress-bar-fill');
        if (!fill) throw new Error('Progress bar not rendered');
        return fill;
    }

    function stageStates(h: Harness): Array<string | null> {
        return Array.from(h.el.querySelectorAll('.ytc-progress-stage')).map(el => el.getAttribute('data-state'));
    }

    it('advances the progress bar through a CSS variable and the checklist through data-state', async () => {
        let report: ((stage: 'metadata' | 'transcript' | 'ai' | 'save') => void) | undefined;
        let finish: ((result: ProcessingResult) => void) | undefined;
        const h = openModal(
            (_url, options) =>
                new Promise<ProcessingResult>(resolve => {
                    report = stage => options?.onProgress?.({ stage });
                    finish = resolve;
                }),
        );
        type(h, URL_A);
        processButton(h).click();
        await settle();

        report?.('transcript');
        expect(progressFill(h).style.getPropertyValue('--ytc-progress')).toBe('25%');
        expect(progressFill(h).style.width).toBe(''); // never an inline width: the stylesheet's !important would win
        expect(stageStates(h)).toEqual(['done', 'active', 'pending', 'pending']);

        report?.('save');
        expect(progressFill(h).style.getPropertyValue('--ytc-progress')).toBe('75%');
        expect(stageStates(h)).toEqual(['done', 'done', 'done', 'active']);

        finish?.({ success: true, filePath: NOTE_A });
        await settle();
        expect(progressFill(h).style.getPropertyValue('--ytc-progress')).toBe('100%');
    });

    it('Mod+O does nothing while the Open button is hidden (a batch that failed part-way)', async () => {
        const h = openModal(async url =>
            url === URL_A ? { success: true, filePath: NOTE_A } : { success: false, error: 'quota exhausted' },
        );
        type(h, `${URL_A} ${URL_B}`);
        processButton(h).click();
        await settle();

        expect(h.el.querySelector('.ytc-secondary-actions')?.classList.contains('is-visible')).toBe(false);
        h.scope.trigger(['Mod'], 'o');
        await settle();
        expect(h.onOpenFile).not.toHaveBeenCalled();
    });

    it('shows the instructions Clear button only when there is something to clear', () => {
        const h = openModal();
        const clear = h.el.querySelector<HTMLButtonElement>('.ytc-clear-instructions-btn');
        const textarea = h.el.querySelector<HTMLTextAreaElement>('.ytc-user-instructions-textarea');
        expect(clear?.classList.contains('ytc-invisible')).toBe(true);

        if (textarea) {
            textarea.value = 'Focus on the benchmarks';
            textarea.dispatchEvent(new Event('input'));
        }
        expect(clear?.classList.contains('ytc-invisible')).toBe(false);

        clear?.click();
        expect(textarea?.value).toBe('');
        expect(clear?.classList.contains('ytc-invisible')).toBe(true);
    });

    it('shows Format, Provider and Model side by side, with nothing to expand first', () => {
        const h = openModal();
        const labels = [...h.el.querySelectorAll('.ytc-controls-row .ytc-field-label')].map(l => l.textContent);

        expect(labels).toEqual(['Format', 'Provider', 'Model']);
        expect(h.el.querySelector('#ytc-provider-select')).not.toBeNull();
        expect(h.el.querySelector('#ytc-model-select')).not.toBeNull();
    });

    it('keeps the instructions behind a toggle until wanted, and open while they hold text', () => {
        const h = openModal();
        const toggle = h.el.querySelector<HTMLButtonElement>('.ytc-instructions-toggle');
        const wrapper = h.el.querySelector('.ytc-user-instructions-wrapper');
        expect(wrapper?.classList.contains('is-visible')).toBe(false);

        toggle?.click();
        expect(wrapper?.classList.contains('is-visible')).toBe(true);
        expect(toggle?.getAttribute('aria-expanded')).toBe('true');

        const textarea = h.el.querySelector<HTMLTextAreaElement>('.ytc-user-instructions-textarea');
        if (textarea) {
            textarea.value = 'focus on the code';
            textarea.dispatchEvent(new Event('input'));
        }
        toggle?.click();
        expect(wrapper?.classList.contains('is-visible')).toBe(true);
    });

    it('leaves the URL hint empty (collapsed by `:empty`) until there is something to say', () => {
        const h = openModal();
        const hint = h.el.querySelector<HTMLElement>('.ytc-url-count-hint');
        expect(hint?.textContent).toBe('');

        type(h, `${URL_A} ${URL_B}`);
        expect(hint?.textContent).toContain('2 videos detected');
    });

    it('marks the failure line and result links with classes', async () => {
        const h = openModal(async url =>
            url === URL_A ? { success: true, filePath: NOTE_A } : { success: false, error: 'quota exhausted' },
        );
        type(h, `${URL_A} ${URL_B}`);
        processButton(h).click();
        await settle();

        const errors = h.el.querySelectorAll('.ytc-detail-line.is-error');
        expect(errors).toHaveLength(1);
        expect(errors[0]?.textContent).toBe('quota exhausted');
        // Said once: the status line under the link does not repeat it.
        expect(h.el.querySelector('.ytc-validation-message')?.textContent).toBe('');
        expect(h.el.querySelector(`a.ytc-note-link[title="${NOTE_A}"]`)).not.toBeNull();
        expect(h.el.querySelectorAll('.ytc-batch-row')).toHaveLength(2);
    });

    it('writes no static inline styles anywhere in the rendered modal', async () => {
        const h = openModal(async url =>
            url === URL_A ? { success: true, filePath: NOTE_A } : { success: false, error: 'quota exhausted' },
        );
        type(h, `${URL_A} ${URL_B}`);
        processButton(h).click();
        await settle();

        const styled = Array.from(h.el.querySelectorAll<HTMLElement>('[style]'))
            .map(el => el.getAttribute('style') ?? '')
            .filter(style => style.split(';').some(decl => decl.trim() && !decl.trim().startsWith('--')));
        expect(styled).toEqual([]);
    });
});
