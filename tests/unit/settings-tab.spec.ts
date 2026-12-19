/**
 * YouTubeSettingsTab, rendered for real under the Obsidian mock.
 *
 * The mock's `Setting` renders live controls (text, textarea, toggle, dropdown,
 * slider, button) whose `onChange` / `onClick` fire on user events, so every
 * spec here drives the tab the way a user does and asserts on what reaches
 * `onSettingsChange` — the plugin's save path — and on what the tab shows.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { YouTubeSettingsTab } from '../../src/settings-tab';
import { MockApp, getNoticeMessages, requireApiVersion, resetNoticeCalls } from '../__mocks__/obsidian';

const requireApiVersionMock = requireApiVersion as jest.Mock<(version: string) => boolean>;
import { MESSAGES } from '../../src/constants/messages';
import type { YouTubePluginSettings } from '../../src/types';
import { logger } from '../../src/services/logger';

const GEMINI_KEY = `AIzaSy${'A'.repeat(33)}`;
const OPENROUTER_KEY = `sk-or-v1-${'b'.repeat(40)}`;

function makeSettings(over: Partial<YouTubePluginSettings> = {}): YouTubePluginSettings {
    return {
        geminiApiKey: '',
        groqApiKey: '',
        ollamaApiKey: '',
        ollamaEndpoint: 'http://localhost:11434',
        huggingFaceApiKey: '',
        openRouterApiKey: '',
        outputPath: 'YouTube/Notes',
        useEnvironmentVariables: false,
        environmentPrefix: 'YTC',
        performanceMode: 'balanced',
        enableParallelProcessing: true,
        enableAutoFallback: true,
        preferMultimodal: true,
        transcriptLanguage: '',
        includeTimestamps: true,
        warnOnDuplicates: true,
        persistTranscriptCache: false,
        requireTranscript: true,
        transcribeWithoutCaptions: true,
        customPrompts: {},
        defaultMaxTokens: 4096,
        defaultTemperature: 0.5,
        ...over,
    };
}

interface Mounted {
    tab: YouTubeSettingsTab;
    plugin: { settings: YouTubePluginSettings };
    onSettingsChange: jest.Mock<(s: YouTubePluginSettings) => Promise<void>>;
    el: HTMLElement;
    /** The settings object of the most recent save. */
    lastSaved: () => YouTubePluginSettings | undefined;
}

/** Mount the tab the way main.ts does: `plugin.settings` follows every save. */
function mount(settings: YouTubePluginSettings = makeSettings()): Mounted {
    const plugin = { settings: { ...settings } };
    const onSettingsChange = jest.fn(async (next: YouTubePluginSettings) => {
        plugin.settings = { ...next };
    });
    const tab = new YouTubeSettingsTab(new MockApp() as never, { plugin: plugin as never, onSettingsChange });
    document.body.appendChild(tab.containerEl);
    tab.display();
    return {
        tab,
        plugin,
        onSettingsChange,
        el: tab.containerEl,
        lastSaved: () => onSettingsChange.mock.calls.at(-1)?.[0],
    };
}

/** Drain the async onChange → validate → save chain (microtasks only, fake-timer safe). */
async function flush(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

function settingNamed(el: HTMLElement, name: string): HTMLElement {
    const item = Array.from(el.querySelectorAll<HTMLElement>('.setting-item')).find(
        candidate => candidate.querySelector('.setting-item-name')?.textContent === name,
    );
    if (!item) throw new Error(`No setting named "${name}"`);
    return item;
}

function apiCard(el: HTMLElement, name: string): HTMLElement {
    const card = Array.from(el.querySelectorAll<HTMLElement>('.ytc-settings-api-card')).find(
        candidate => candidate.querySelector('.ytc-settings-api-name')?.textContent === name,
    );
    if (!card) throw new Error(`No API card named "${name}"`);
    return card;
}

function badge(el: HTMLElement): string | null | undefined {
    return el.querySelector('.ytc-settings-badge')?.textContent;
}

function banner(el: HTMLElement): string {
    return el.querySelector('.ytc-settings-validation')?.textContent ?? '';
}

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string, event: 'input' | 'change'): void {
    input.value = value;
    input.dispatchEvent(new Event(event));
}

function toastTexts(): string[] {
    return Array.from(document.querySelectorAll('.ytc-settings-toast')).map(t => t.textContent ?? '');
}

/** Click Confirm / Cancel in the ConfirmationModal the tab opened. */
async function answerConfirmation(confirm: boolean): Promise<void> {
    await flush();
    const button = document.querySelector<HTMLButtonElement>(
        confirm ? 'button[aria-label^="Confirm:"]' : 'button[aria-label^="Cancel:"]',
    );
    if (!button) throw new Error('No confirmation dialog is open');
    button.click();
    await flush();
}

beforeEach(() => {
    jest.useFakeTimers();
    resetNoticeCalls();
    localStorage.clear();
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('settings tab — rendering and readiness', () => {
    it('renders every section and setting', () => {
        const { el } = mount();
        const sections = Array.from(el.querySelectorAll('.ytc-settings-section-title')).map(e => e.textContent);
        expect(sections).toEqual(['API Keys', 'Prompt templates', 'AI', 'Output', 'Advanced']);
        for (const name of ['Max Tokens', 'Temperature', 'Performance', 'Folder', 'Env Variables']) {
            expect(settingNamed(el, name)).toBeTruthy();
        }
        expect(el.querySelectorAll('.ytc-settings-api-card')).toHaveLength(6); // 5 keys + Ollama endpoint
    });

    it('shows SETUP with no provider key', () => {
        expect(badge(mount().el)).toBe('SETUP');
    });

    it.each([
        ['openRouterApiKey', OPENROUTER_KEY],
        ['huggingFaceApiKey', `hf_${'c'.repeat(30)}`],
        ['geminiApiKey', GEMINI_KEY],
    ] as const)('shows READY with only %s configured (any provider counts)', (field, key) => {
        expect(badge(mount(makeSettings({ [field]: key })).el)).toBe('READY');
    });

    it('shows READY in environment-variable mode with a prefix and no stored key', () => {
        expect(badge(mount(makeSettings({ useEnvironmentVariables: true })).el)).toBe('READY');
        expect(badge(mount(makeSettings({ useEnvironmentVariables: true, environmentPrefix: ' ' })).el)).toBe('SETUP');
    });

    it('remembers which sections are open across re-renders', () => {
        const first = mount();
        const header = first.el.querySelectorAll<HTMLElement>('.ytc-settings-section-header')[2]; // AI
        header?.click();
        expect(header?.parentElement?.classList.contains('is-open')).toBe(true);

        const second = mount();
        const reopened = second.el.querySelectorAll<HTMLElement>('.ytc-settings-section')[2];
        expect(reopened?.classList.contains('is-open')).toBe(true);
        expect(second.el.querySelectorAll('.ytc-settings-section.is-open')).toHaveLength(1);
    });
});

describe('settings tab — API keys', () => {
    it('saves a typed key and flips the status dot and badge', async () => {
        const m = mount();
        const card = apiCard(m.el, 'Gemini');
        typeInto(card.querySelector('input') as HTMLInputElement, `  ${GEMINI_KEY}  `, 'change');
        await flush();

        expect(m.lastSaved()?.geminiApiKey).toBe(GEMINI_KEY);
        expect(card.querySelector('.ytc-settings-api-dot')?.classList.contains('has-key')).toBe(true);
        expect(badge(m.el)).toBe('READY');
    });

    it('masks a stored key and reveals it only on the eye toggle', () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        const card = apiCard(m.el, 'Gemini');
        const input = card.querySelector('input') as HTMLInputElement;
        const eye = card.querySelectorAll('button')[0] as HTMLButtonElement;

        expect(input.type).toBe('password');
        expect(input.value).not.toBe(GEMINI_KEY);
        expect(input.value).not.toContain(GEMINI_KEY.slice(6, 30));

        eye.click();
        expect(input.type).toBe('text');
        expect(input.value).toBe(GEMINI_KEY);

        eye.click();
        expect(input.type).toBe('password');
        expect(input.value).not.toBe(GEMINI_KEY);
    });

    it('saves a key with an unexpected prefix but shows a non-blocking warning', async () => {
        const m = mount();
        typeInto(apiCard(m.el, 'Gemini').querySelector('input') as HTMLInputElement, 'not-a-gemini-key-123', 'change');
        await flush();

        expect(m.lastSaved()?.geminiApiKey).toBe('not-a-gemini-key-123');
        expect(banner(m.el)).toContain('ℹ️');
    });

    it('does not save the removal of the only key, and explains why', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        typeInto(apiCard(m.el, 'Gemini').querySelector('input') as HTMLInputElement, '', 'change');
        await flush();

        expect(m.onSettingsChange).not.toHaveBeenCalled();
        expect(banner(m.el)).toContain(MESSAGES.ERRORS.MISSING_API_KEYS);
        expect(badge(m.el)).toBe('SETUP');
    });

    describe('Test button', () => {
        let fetchMock: jest.Mock<(url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number }>>;

        beforeEach(() => {
            fetchMock = jest.fn(async () => ({ ok: true, status: 200 }));
            (global as unknown as { fetch: unknown }).fetch = fetchMock;
        });

        afterEach(() => {
            delete (global as { fetch?: unknown }).fetch;
        });

        const testButton = (el: HTMLElement, name: string) =>
            apiCard(el, name).querySelectorAll('button')[1] as HTMLButtonElement;

        it('says there is no key instead of calling the provider', async () => {
            const m = mount();
            testButton(m.el, 'Gemini').click();
            await flush();
            expect(fetchMock).not.toHaveBeenCalled();
            expect(toastTexts().join()).toContain('No Gemini key');
        });

        it('sends the key in a header, never the URL, and reports success', async () => {
            const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
            testButton(m.el, 'Gemini').click();
            await flush();

            const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
            expect(url).not.toContain(GEMINI_KEY);
            expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(GEMINI_KEY);
            expect(toastTexts().join()).toContain('Gemini valid');
        });

        it('logs why a key test failed (the HTTP status), never the key', async () => {
            fetchMock.mockResolvedValueOnce({ ok: false, status: 401 });
            const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const m = mount(makeSettings({ openRouterApiKey: OPENROUTER_KEY }));
            testButton(m.el, 'OpenRouter').click();
            await flush();

            const call = warn.mock.calls.find(([message]) => message === 'API key test failed');
            expect(call?.[1]).toBe('Settings');
            expect(call?.[2]).toEqual({ provider: 'OpenRouter', error: 'HTTP 401' });
            expect(JSON.stringify(call)).not.toContain(OPENROUTER_KEY);
            warn.mockRestore();
        });

        it('reports a rejected key and re-enables the button afterwards', async () => {
            fetchMock.mockResolvedValueOnce({ ok: false, status: 401 });
            const m = mount(makeSettings({ openRouterApiKey: OPENROUTER_KEY }));
            const button = testButton(m.el, 'OpenRouter');
            button.click();
            await flush();

            expect(toastTexts().join()).toContain('OpenRouter failed');
            expect(button.disabled).toBe(true);
            jest.advanceTimersByTime(2500);
            expect(button.disabled).toBe(false);
            expect(button.textContent).toBe('✓');
        });
    });
});

describe('settings tab — generation and output settings', () => {
    const ready = () => makeSettings({ geminiApiKey: GEMINI_KEY });

    it('saves Max Tokens as an integer and Temperature as a float', async () => {
        const m = mount(ready());
        const sliders = m.el.querySelectorAll<HTMLInputElement>('input[type="range"]');
        typeInto(sliders[0] as HTMLInputElement, '2048', 'change');
        await flush();
        expect(m.lastSaved()?.defaultMaxTokens).toBe(2048);

        typeInto(sliders[1] as HTMLInputElement, '0.7', 'change');
        await flush();
        expect(m.lastSaved()?.defaultTemperature).toBeCloseTo(0.7);
    });

    it('labels slider values itself only before Obsidian 1.16, which shows them inline', async () => {
        expect(mount(ready()).el.querySelector('.ytc-slider-value')).toBeNull();

        requireApiVersionMock.mockReturnValue(false);
        try {
            const m = mount(ready());
            const label = m.el.querySelector('.ytc-slider-value');
            expect(label?.textContent).toBe(String(ready().defaultMaxTokens));

            typeInto(m.el.querySelector('input[type="range"]') as HTMLInputElement, '2048', 'change');
            await flush();
            expect(label?.textContent).toBe('2048');
        } finally {
            requireApiVersionMock.mockReturnValue(true);
        }
    });

    it('saves the performance mode', async () => {
        const m = mount(ready());
        const select = settingNamed(m.el, 'Performance').querySelector('select') as HTMLSelectElement;
        expect(select.value).toBe('balanced');
        select.value = 'quality';
        select.dispatchEvent(new Event('change'));
        await flush();
        expect(m.lastSaved()?.performanceMode).toBe('quality');
    });

    it('falls back to the default folder when the field is cleared', async () => {
        const m = mount(ready());
        typeInto(settingNamed(m.el, 'Folder').querySelector('input') as HTMLInputElement, '   ', 'input');
        await flush();
        expect(m.lastSaved()?.outputPath).toBe('YouTube/Processed Videos');
    });

    it('normalises the transcript language code', async () => {
        const m = mount(ready());
        typeInto(settingNamed(m.el, 'Transcript language').querySelector('input') as HTMLInputElement, ' ES ', 'input');
        await flush();
        expect(m.lastSaved()?.transcriptLanguage).toBe('es');
    });

    it.each([
        ['Include timestamp links', 'includeTimestamps', true],
        ['Warn about already-processed videos', 'warnOnDuplicates', true],
        ['Cache transcripts on disk', 'persistTranscriptCache', false],
        ['Transcribe videos without captions', 'transcribeWithoutCaptions', true],
        ['Require a transcript', 'requireTranscript', true],
    ] as const)('toggling "%s" saves %s', async (name, field, initial) => {
        const m = mount(ready());
        const toggle = settingNamed(m.el, name).querySelector('.checkbox-container') as HTMLElement;
        expect(toggle.classList.contains('is-enabled')).toBe(initial);
        toggle.click();
        await flush();
        expect(m.lastSaved()?.[field]).toBe(!initial);
    });

    it('warns when env mode is switched on while keys are still stored', async () => {
        const m = mount(ready());
        (settingNamed(m.el, 'Env Variables').querySelector('.checkbox-container') as HTMLElement).click();
        await flush();
        expect(m.lastSaved()?.useEnvironmentVariables).toBe(true);
        expect(getNoticeMessages().some(msg => msg.includes('still stored in data.json'))).toBe(true);
    });
});

describe('settings tab — prompt templates', () => {
    const ready = () => makeSettings({ geminiApiKey: GEMINI_KEY });
    const textarea = (el: HTMLElement) =>
        settingNamed(el, 'Quick Notes').querySelector('textarea') as HTMLTextAreaElement;

    it('debounces keystrokes into a single save of the latest text', async () => {
        const m = mount(ready());
        typeInto(textarea(m.el), 'F', 'input');
        typeInto(textarea(m.el), 'Fo', 'input');
        typeInto(textarea(m.el), 'Focus on code', 'input');
        await flush();
        expect(m.onSettingsChange).not.toHaveBeenCalled();

        jest.advanceTimersByTime(500);
        await flush();
        expect(m.onSettingsChange).toHaveBeenCalledTimes(1);
        expect(m.lastSaved()?.customPrompts?.['quick-notes']).toBe('Focus on code');
    });

    it('saves immediately on blur', async () => {
        const m = mount(ready());
        typeInto(textarea(m.el), 'Bullets only', 'input');
        textarea(m.el).dispatchEvent(new Event('blur'));
        await flush();
        expect(m.lastSaved()?.customPrompts?.['quick-notes']).toBe('Bullets only');
    });

    it('saves a pending edit when the settings tab closes', async () => {
        const m = mount(ready());
        typeInto(textarea(m.el), 'Closing fast', 'input');
        m.tab.hide();
        await flush();
        expect(m.lastSaved()?.customPrompts?.['quick-notes']).toBe('Closing fast');
    });

    it('removes the override when the text is cleared', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY, customPrompts: { 'quick-notes': 'old' } }));
        expect(textarea(m.el).value).toBe('old');
        typeInto(textarea(m.el), '   ', 'input');
        jest.advanceTimersByTime(500);
        await flush();
        expect(m.lastSaved()?.customPrompts).not.toHaveProperty('quick-notes');
    });

    it('Reset drops a still-pending keystroke and clears the override', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY, customPrompts: { 'quick-notes': 'old' } }));
        typeInto(textarea(m.el), 'typed but not yet saved', 'input');
        (settingNamed(m.el, 'Quick Notes').querySelector('button') as HTMLButtonElement).click();
        await flush();
        jest.advanceTimersByTime(1000); // the cancelled debounce must not fire
        await flush();

        expect(m.onSettingsChange).toHaveBeenCalledTimes(1);
        expect(m.lastSaved()?.customPrompts).toEqual({});
        expect(textarea(m.el).value).toBe('');
    });

    it('caps the textarea at the maximum prompt length', () => {
        expect(textarea(mount(ready()).el).maxLength).toBeGreaterThan(0);
    });
});

describe('settings tab — Clear Keys', () => {
    it('clears every stored key on disk and keeps them cleared after re-render', async () => {
        const m = mount(
            makeSettings({ geminiApiKey: GEMINI_KEY, openRouterApiKey: OPENROUTER_KEY, useEnvironmentVariables: true }),
        );
        (m.el.querySelector('button.mod-warning') as HTMLButtonElement).click();
        await answerConfirmation(true);

        expect(m.lastSaved()?.geminiApiKey).toBe('');
        expect(m.lastSaved()?.openRouterApiKey).toBe('');
        expect(m.plugin.settings.geminiApiKey).toBe('');
        expect(apiCard(m.el, 'Gemini').querySelector('.ytc-settings-api-dot')?.classList.contains('no-key')).toBe(true);
    });

    it('clears keys even when no provider remains (clearing must not be blocked by validation)', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        (m.el.querySelector('button.mod-warning') as HTMLButtonElement).click();
        await answerConfirmation(true);

        expect(m.lastSaved()?.geminiApiKey).toBe('');
    });

    it('does nothing when the confirmation is declined', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        (m.el.querySelector('button.mod-warning') as HTMLButtonElement).click();
        await answerConfirmation(false);
        expect(m.onSettingsChange).not.toHaveBeenCalled();
    });
});

describe('settings tab — export, import, reset', () => {
    function openManageMenuItem(el: HTMLElement, label: 'Export' | 'Import'): void {
        (el.querySelector('button[title="Manage"]') as HTMLButtonElement).click();
        const item = Array.from(el.querySelectorAll<HTMLElement>('.ytc-settings-mini-menu-item')).find(i =>
            i.textContent?.includes(label),
        );
        if (!item) throw new Error(`No ${label} menu item`);
        item.click();
    }

    it('exports settings as JSON without any API key', async () => {
        let exported: Blob | undefined;
        (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (blob: Blob) => {
            exported = blob;
            return 'blob:mock';
        };
        (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
        const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY, openRouterApiKey: OPENROUTER_KEY }));
        openManageMenuItem(m.el, 'Export');

        expect(click).toHaveBeenCalled();
        const text = await new Promise<string>(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.readAsText(exported as Blob);
            jest.runAllTimers();
        });
        expect(text).not.toContain(GEMINI_KEY);
        expect(text).not.toContain(OPENROUTER_KEY);
        const json = JSON.parse(text) as Record<string, unknown>;
        expect(json).not.toHaveProperty('geminiApiKey');
        expect(json.keysExported).toBe(false);
        expect(json.outputPath).toBe('YouTube/Notes');
    });

    /** Start an import of `content` and return once the file has been read. */
    async function importFile(el: HTMLElement, content: string): Promise<void> {
        let fileInput: HTMLInputElement | undefined;
        jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            if (this.type === 'file') fileInput = this;
        });
        openManageMenuItem(el, 'Import');
        if (!fileInput) throw new Error('Import did not open a file picker');
        Object.defineProperty(fileInput, 'files', { value: [{ text: async () => content }] });
        fileInput.dispatchEvent(new Event('change'));
        await flush();
    }

    it('imports after confirmation, keeping stored keys the file does not carry', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        await importFile(
            m.el,
            JSON.stringify({ outputPath: 'Imported/Path', geminiApiKey: '', keysExported: false, keysNote: 'x' }),
        );
        await answerConfirmation(true);

        const saved = m.lastSaved();
        expect(saved?.outputPath).toBe('Imported/Path');
        expect(saved?.geminiApiKey).toBe(GEMINI_KEY);
        expect(saved).not.toHaveProperty('keysExported');
        expect(saved).not.toHaveProperty('keysNote');
    });

    it('changes nothing when the import is cancelled', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        await importFile(m.el, JSON.stringify({ outputPath: 'Imported/Path' }));
        await answerConfirmation(false);
        expect(m.onSettingsChange).not.toHaveBeenCalled();
    });

    it('reports an unreadable file', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        await importFile(m.el, '{ not json');
        expect(toastTexts().join()).toContain('Import failed');
        expect(m.onSettingsChange).not.toHaveBeenCalled();
    });

    it('resets to defaults after confirmation, keeping API keys', async () => {
        const m = mount(
            makeSettings({
                geminiApiKey: GEMINI_KEY,
                outputPath: 'Custom',
                customPrompts: { 'quick-notes': 'x' },
                performanceMode: 'fast',
            }),
        );
        (m.el.querySelector('button[title="Reset"]') as HTMLButtonElement).click();
        await answerConfirmation(true);

        const saved = m.lastSaved();
        expect(saved?.geminiApiKey).toBe(GEMINI_KEY);
        expect(saved?.outputPath).toBe('YouTube/Processed Videos');
        expect(saved?.customPrompts).toEqual({});
        expect(saved?.performanceMode).toBe('balanced');
    });

    it('does not reset when the confirmation is cancelled', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        (m.el.querySelector('button[title="Reset"]') as HTMLButtonElement).click();
        await answerConfirmation(false);
        expect(m.onSettingsChange).not.toHaveBeenCalled();
    });
});

describe('settings tab — styling hooks (classes, not inline styles)', () => {
    it('hides the validation banner by class when there is nothing to say', async () => {
        const m = mount(makeSettings({ geminiApiKey: GEMINI_KEY }));
        const box = m.el.querySelector('.ytc-settings-validation');
        expect(box?.classList.contains('is-empty')).toBe(true);

        typeInto(apiCard(m.el, 'Gemini').querySelector('input') as HTMLInputElement, 'not-a-gemini-key-123', 'change');
        await flush();
        expect(box?.classList.contains('is-empty')).toBe(false);
        expect(box?.querySelector('.ytc-settings-validation-icon')?.textContent).toBe('ℹ️');
    });

    it('colours each provider icon through a per-provider class', () => {
        const m = mount();
        for (const [name, field] of [
            ['Gemini', 'geminiApiKey'],
            ['Groq', 'groqApiKey'],
            ['HuggingFace', 'huggingFaceApiKey'],
            ['OpenRouter', 'openRouterApiKey'],
            ['Ollama', 'ollamaApiKey'],
        ]) {
            expect(apiCard(m.el, name).querySelector('.ytc-settings-api-icon')?.classList.contains(`is-${field}`)).toBe(
                true,
            );
        }
    });

    it('anchors the Manage menu under its button through CSS variables', () => {
        const m = mount();
        const manage = m.el.querySelector('button[title="Manage"]') as HTMLButtonElement;
        jest.spyOn(manage, 'getBoundingClientRect').mockReturnValue({ bottom: 40, right: 900 } as DOMRect);
        manage.click();

        const menu = m.el.querySelector<HTMLElement>('.ytc-settings-mini-menu');
        expect(menu?.style.getPropertyValue('--ytc-menu-top')).toBe('44px');
        expect(menu?.style.getPropertyValue('--ytc-menu-right')).toBe(`${window.innerWidth - 900}px`);
        expect(menu?.style.position).toBe('');
    });

    it('writes no static inline styles anywhere in the rendered tab', () => {
        const m = mount();
        const styled = Array.from(m.el.querySelectorAll<HTMLElement>('[style]'))
            .map(el => el.getAttribute('style') ?? '')
            .filter(style => style.split(';').some(decl => decl.trim() && !decl.trim().startsWith('--')));
        expect(styled).toEqual([]);
    });
});
