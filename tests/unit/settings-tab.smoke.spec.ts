/**
 * Smoke tests for the settings tab — the credential-entry surface the audits
 * flagged as the highest-risk untested code. These render the real tab against
 * the functional Obsidian mock and assert the behaviors an on-call engineer
 * would actually care about: keys are masked, a mask is never committed as a
 * credential, Clear Keys persists, and the yt-dlp fallback toggle is present.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { YouTubeSettingsTab } from '../../src/settings-tab';
import { YouTubePluginSettings } from '../../src/types';

jest.mock('../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../src/services/logger')>('../../src/services/logger'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const onSettingsChange = jest.fn(async () => undefined);

function makeTab(settings: Partial<YouTubePluginSettings> = {}): YouTubeSettingsTab {
    const merged = {
        geminiApiKey: '',
        groqApiKey: '',
        ollamaApiKey: '',
        ollamaEndpoint: 'http://localhost:11434',
        huggingFaceApiKey: '',
        openRouterApiKey: '',
        outputPath: 'YouTube/Processed Videos',
        useEnvironmentVariables: false,
        environmentPrefix: 'YTC',
        performanceMode: 'balanced' as const,
        enableAutoFallback: true,
        enableYtDlpFallback: false,
        ytDlpPath: 'yt-dlp',
        transcriptLanguage: '',
        includeTimestamps: true,
        warnOnDuplicates: true,
        customPrompts: {},
        defaultMaxTokens: 4096,
        defaultTemperature: 0.5,
        ...settings,
    };
    const plugin = { settings: merged, manifest: { version: 'test' } };
    return new YouTubeSettingsTab({} as never, {
        plugin: plugin as never,
        onSettingsChange,
    });
}

/** Find a rendered Setting block by its visible name. */
function settingBlock(container: HTMLElement, name: string): HTMLElement | undefined {
    return [...container.querySelectorAll<HTMLElement>('.setting-item')].find(
        el => el.querySelector('.setting-item-name')?.textContent === name,
    );
}

describe('YouTubeSettingsTab (smoke)', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        localStorage.clear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('renders the yt-dlp fallback toggle and binary field in Advanced', () => {
        const tab = makeTab();
        tab.display();

        const html = tab.containerEl.textContent ?? '';
        expect(html).toContain('yt-dlp transcript fallback');
        expect(html).toContain('yt-dlp binary');
    });

    it('pre-fills key fields with the masked credential, never the real key', () => {
        const tab = makeTab({ huggingFaceApiKey: 'hf_realcredential12345' });
        tab.display();

        const inputs = [...tab.containerEl.querySelectorAll<HTMLInputElement>('input')];
        const hfInput = inputs.find(input => input.value.includes('hf_'));
        expect(hfInput).toBeDefined();
        expect(hfInput?.value).not.toBe('hf_realcredential12345');
        expect(hfInput?.value).toContain('*');
    });

    it('never persists an edit that only touched the mask', async () => {
        const tab = makeTab({ huggingFaceApiKey: 'hf_realcredential12345' });
        tab.display();

        const inputs = [...tab.containerEl.querySelectorAll<HTMLInputElement>('input')];
        const hfInput = inputs.find(input => input.value.includes('*'))!;
        hfInput.value = 'hf_AbCd****…****wXy';
        hfInput.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(onSettingsChange).not.toHaveBeenCalled();
    });

    it('persists cleared keys when Clear Keys is confirmed', async () => {
        const tab = makeTab({ huggingFaceApiKey: 'hf_realcredential12345', groqApiKey: 'gsk_realkey' });
        tab.display();

        const clearButton = [...tab.containerEl.querySelectorAll<HTMLButtonElement>('button')].find(button =>
            (button.textContent ?? '').includes('Clear Keys'),
        )!;
        clearButton.click();
        // Confirm in the dialog (opened after a dynamic import, so give it a few turns).
        let confirmButton: HTMLButtonElement | null = null;
        for (let turn = 0; turn < 20 && !confirmButton; turn++) {
            await new Promise(resolve => setTimeout(resolve, 0));
            confirmButton = document.querySelector<HTMLButtonElement>('button[aria-label^="Confirm:"]');
        }
        confirmButton?.click();
        for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve, 0));

        expect(onSettingsChange).toHaveBeenCalled();
        const persisted = onSettingsChange.mock.calls[0]?.[0] as Record<string, string>;
        expect(persisted.huggingFaceApiKey).toBe('');
        expect(persisted.groqApiKey).toBe('');
    });
});
