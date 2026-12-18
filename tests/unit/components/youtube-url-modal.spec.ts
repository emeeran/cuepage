/**
 * Smoke tests for the URL modal's provider wiring. The modal is a 1700-line
 * component; these pin the pieces on-call actually gets paged for: the
 * dropdown must list every CONFIGURED provider (it used to hardcode five and
 * omit Hugging Face entirely) and honor the selected provider.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { YouTubeUrlModal } from '../../../src/components/features/youtube/youtube-url-modal';
import { MockApp } from '../../__mocks__/obsidian';

jest.mock('../../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../../src/services/logger')>('../../../src/services/logger'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const PROVIDERS = ['Google Gemini', 'OpenRouter', 'Groq', 'Ollama Cloud', 'Hugging Face', 'Ollama'];

function makeModal(overrides: Record<string, unknown> = {}): YouTubeUrlModal {
    return new YouTubeUrlModal(
        new MockApp() as never,
        {
            onProcess: jest.fn(),
            onOpenFile: jest.fn(),
            providers: PROVIDERS,
            onSettingsChange: jest.fn(),
            onModalClosed: jest.fn(),
            ...overrides,
        } as never,
    );
}

function providerOptions(modal: YouTubeUrlModal): string[] {
    const select = (modal as unknown as { providerSelect: HTMLSelectElement }).providerSelect;
    return [...select.querySelectorAll('option')].map(option => option.value);
}

describe('YouTubeUrlModal provider wiring (smoke)', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('builds the provider dropdown from the configured provider list', () => {
        const modal = makeModal();
        let createError = 'none';
        (modal as unknown as Record<string, unknown>).createModalContent = function (): void {
            try {
                (Object.getPrototypeOf(modal) as unknown as { createModalContent: () => void }).createModalContent.call(
                    modal,
                );
            } catch (error) {
                createError = `${(error as Error).name}: ${(error as Error).message}`;
            }
        };
        modal.open();

        if (createError !== 'none') throw new Error(`PROBE createModalContent threw: ${createError}`);
        expect(providerOptions(modal)).toEqual(PROVIDERS);
        modal.close();
    });

    it('includes Hugging Face when it is a configured provider', () => {
        const modal = makeModal();
        modal.open();

        expect(providerOptions(modal)).toContain('Hugging Face');
        modal.close();
    });

    it('defaults to Google Gemini when no preference exists', () => {
        const modal = makeModal();
        modal.open();

        const select = (modal as unknown as { providerSelect: HTMLSelectElement }).providerSelect;
        expect(select.value).toBe('Google Gemini');
        modal.close();
    });
});
