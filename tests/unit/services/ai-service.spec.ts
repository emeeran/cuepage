/**
 * Unit tests for AIService
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { AIService } from '../../../src/services/ai-service';
import { PROVIDER_MODEL_OPTIONS } from '../../../src/ai/api';
import { AIProvider, YouTubePluginSettings } from '../../../src/types';
import { createMockSettings } from '@tests/utils/test-helpers';
import { logger } from '../../../src/services/logger';

// Mock the dependencies before importing
jest.mock('../../../src/services/logger', () => ({
    ...jest.requireActual<typeof import('../../../src/services/logger')>('../../../src/services/logger'),
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

describe('AIService', () => {
    let mockProviders: AIProvider[];
    let mockSettings: YouTubePluginSettings;
    let aiService: AIService;

    beforeEach(() => {
        mockProviders = [
            {
                name: 'Google Gemini',
                model: 'gemini-pro',
                process: jest.fn().mockResolvedValue('Test response from Gemini'),
            } as unknown as AIProvider,
            {
                name: 'Groq',
                model: 'llama2-70b',
                process: jest.fn().mockResolvedValue('Test response from Groq'),
            } as unknown as AIProvider,
        ];

        mockSettings = createMockSettings({
            geminiApiKey: 'test-gemini-key',
            groqApiKey: 'test-groq-key',
            performanceMode: 'balanced' as const,
        });
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('should throw error when no providers are provided', () => {
        expect(() => {
            new AIService([]);
        }).toThrow('At least one AI provider is required');
    });

    describe('processWith', () => {
        beforeEach(() => {
            aiService = new AIService(mockProviders);
        });

        it('should process with specific provider', async () => {
            const result = await aiService.processWith('Groq', 'test prompt');
            expect(result.provider).toBe('Groq');
        });

        it('should throw for unknown provider', async () => {
            await expect(aiService.processWith('Unknown', 'test prompt')).rejects.toThrow(
                'Provider "Unknown" not found',
            );
        });

        it('logs each fallback provider that fails, naming it', async () => {
            (mockProviders[0].process as jest.Mock).mockRejectedValueOnce(new Error('primary down'));
            (mockProviders[1].process as jest.Mock).mockRejectedValueOnce(new Error('fallback down'));
            await expect(
                aiService.processWith('Google Gemini', 'test prompt', undefined, undefined, true),
            ).rejects.toThrow();
            expect(logger.warn).toHaveBeenCalledWith('Fallback provider Groq failed: fallback down', 'AIService');
        });

        it('logs when the live model list fails and the built-in list is used', async () => {
            const groq = mockProviders[1] as unknown as { listModels: () => Promise<string[]> };
            groq.listModels = jest.fn(async () => {
                throw new Error('offline');
            });
            const models = await aiService.fetchLatestModelsForProvider('Groq', true);
            expect(models).toEqual(aiService.getProviderModels('Groq'));
            expect(logger.warn).toHaveBeenCalledWith(
                'Live model list refresh failed for Groq, using curated list: offline',
                'AIService',
            );
        });

        it('should fallback to another provider on failure', async () => {
            (mockProviders[0].process as jest.Mock).mockRejectedValueOnce(new Error('fail'));
            const result = await aiService.processWith('Google Gemini', 'test prompt', undefined, undefined, true);
            expect(result.provider).toBe('Groq');
        });
    });

    describe('getProviderModels', () => {
        beforeEach(() => {
            aiService = new AIService(mockProviders);
        });

        it('should return the curated models for a known provider', () => {
            const models = aiService.getProviderModels('Google Gemini');
            expect(models).toEqual((PROVIDER_MODEL_OPTIONS['Google Gemini'] ?? []).map(entry => entry.name));
        });

        it('should return empty array for unknown provider', () => {
            const models = aiService.getProviderModels('Unknown Provider');
            expect(models).toEqual([]);
        });
    });
});
