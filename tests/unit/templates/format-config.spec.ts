/** `resolveGenerationParams`: per-format output floors and temperature caps. */

import { describe, it, expect } from '@jest/globals';

import { MAX_OUTPUT_TOKENS, resolveGenerationParams } from '../../../src/templates/format-config';

const DEFAULTS = { maxTokens: 4096, temperature: 0.5 };

describe('resolveGenerationParams', () => {
    it('leaves formats without a floor at the configured values', () => {
        expect(resolveGenerationParams('executive-summary', DEFAULTS)).toEqual(DEFAULTS);
        expect(resolveGenerationParams('quick-notes', DEFAULTS)).toEqual(DEFAULTS);
    });

    it('raises the budget to the format floor', () => {
        expect(resolveGenerationParams('article', DEFAULTS).maxTokens).toBe(8192);
        expect(resolveGenerationParams('technical-analysis', DEFAULTS).maxTokens).toBe(8192);
        expect(resolveGenerationParams('atom-notes', DEFAULTS).maxTokens).toBe(6144);
    });

    it('never lowers a larger configured budget', () => {
        expect(resolveGenerationParams('article', { ...DEFAULTS, maxTokens: 12_000 }).maxTokens).toBe(12_000);
    });

    it('scales the full transcript with the transcript, up to the ceiling', () => {
        expect(resolveGenerationParams('complete-transcription', DEFAULTS, 1_000).maxTokens).toBe(8192);
        expect(resolveGenerationParams('complete-transcription', DEFAULTS, 40_000).maxTokens).toBe(13_200);
        expect(resolveGenerationParams('complete-transcription', DEFAULTS, 150_000).maxTokens).toBe(MAX_OUTPUT_TOKENS);
    });

    it('caps the temperature for the full transcript only', () => {
        expect(resolveGenerationParams('complete-transcription', DEFAULTS).temperature).toBe(0.2);
        expect(resolveGenerationParams('complete-transcription', { ...DEFAULTS, temperature: 0 }).temperature).toBe(0);
        expect(resolveGenerationParams('article', { ...DEFAULTS, temperature: 0.9 }).temperature).toBe(0.9);
    });
});
