/**
 * AI Service - Unified AI processing service
 * Handles provider management, request processing, and fallback strategies
 */

import { AIProvider, AIRequestOptions, AIResponse } from '../types';
import { PROVIDER_MODEL_OPTIONS } from '../ai/api';
import { errorMessage, logger } from './logger';

export class AIService {
    private providerMap: Map<string, AIProvider> = new Map();
    private readonly modelCacheTTL = 1000 * 60 * 60; // 1 hour
    private modelCache = new Map<string, { models: string[]; ts: number }>();

    constructor(providers: AIProvider[]) {
        if (!providers || providers.length === 0) {
            throw new Error('At least one AI provider is required');
        }
        providers.forEach(p => this.providerMap.set(p.name, p));
    }

    /**
     * Process with a specific provider, with optional fallback to the others.
     *
     * `options` rides on the request (signal, token budget, …) so concurrent
     * runs never share generation state through the singleton providers.
     */
    async processWith(
        providerName: string,
        prompt: string,
        overrideModel?: string,
        options?: AIRequestOptions,
        enableFallback = true,
    ): Promise<AIResponse> {
        const provider = this.providerMap.get(providerName);
        if (!provider) {
            throw new Error(`Provider "${providerName}" not found`);
        }

        // Providers are shared singletons, so a model override must be restored
        // afterwards — otherwise it leaks into every later call and concurrent
        // runs clobber each other's model.
        const restoreModel = this.overrideModel(provider, overrideModel);

        try {
            return await this.ask(provider, prompt, options);
        } catch (error) {
            if (enableFallback) {
                const fallback = await this.tryFallbacks(providerName, prompt, options);
                if (fallback) return fallback;
            }
            throw error;
        } finally {
            restoreModel();
        }
    }

    /**
     * Switch the provider to `model` for one request; the returned function puts
     * the previous model back. A no-op for no override or a provider that cannot change model.
     */
    private overrideModel(provider: AIProvider, model?: string): () => void {
        const applyModel = provider.setModel?.bind(provider);
        if (!applyModel || !model) return () => undefined;
        const previousModel = provider.model;
        applyModel(model);
        return () => applyModel(previousModel);
    }

    /** One request to one provider, labelled with the model it actually used. */
    private async ask(provider: AIProvider, prompt: string, options?: AIRequestOptions): Promise<AIResponse> {
        const content = await provider.process(prompt, options);
        return { content, provider: provider.name, model: provider.model || 'default' };
    }

    /** The first other provider that answers, or undefined when every one fails. */
    private async tryFallbacks(
        failedName: string,
        prompt: string,
        options?: AIRequestOptions,
    ): Promise<AIResponse | undefined> {
        for (const [name, fallbackProvider] of this.providerMap) {
            if (name === failedName) continue;
            try {
                return await this.ask(fallbackProvider, prompt, options);
            } catch (fallbackError) {
                // A skipped fallback is invisible otherwise — record why it lost.
                logger.warn(`Fallback provider ${name} failed: ${errorMessage(fallbackError)}`, 'AIService');
            }
        }
        return undefined;
    }

    /**
     * Get available provider names
     */
    /**
     * The first configured provider that can transcribe a YouTube video from its
     * audio (today: Gemini), or undefined when none is configured.
     */
    getVideoTranscriber(): AIProvider | undefined {
        return [...this.providerMap.values()].find(provider => typeof provider.transcribeVideo === 'function');
    }

    getProviderNames(): string[] {
        return Array.from(this.providerMap.keys());
    }

    /**
     * Get models for a specific provider from static options
     */
    getProviderModels(providerName: string): string[] {
        const models = PROVIDER_MODEL_OPTIONS[providerName] ?? [];
        return models.map(m => (typeof m === 'string' ? m : m.name));
    }

    /**
     * Fetch all available models for all providers (live where supported).
     */
    async fetchLatestModels(): Promise<Record<string, string[]>> {
        const result: Record<string, string[]> = {};
        await Promise.all(
            this.getProviderNames().map(async name => {
                result[name] = await this.fetchLatestModelsForProvider(name);
            }),
        );
        return result;
    }

    /**
     * Fetch models for a specific provider. Uses the provider's live `listModels`
     * when available (with a 1-hour in-memory cache, bypassable via `bypassCache`),
     * and falls back to the curated static list on error or for unsupported providers.
     */
    async fetchLatestModelsForProvider(providerName: string, bypassCache = false): Promise<string[]> {
        const provider = this.providerMap.get(providerName);
        const staticModels = this.getProviderModels(providerName);

        if (!provider || typeof provider.listModels !== 'function') {
            return staticModels;
        }

        const cached = bypassCache ? undefined : this.freshCacheEntry(providerName);
        if (cached) return cached.length > 0 ? cached : staticModels;

        try {
            const live = await provider.listModels();
            const ordered = this.orderLiveModels(staticModels, live);
            const result = ordered.length > 0 ? ordered : staticModels;
            this.modelCache.set(providerName, { models: result, ts: Date.now() });
            return result;
        } catch (error) {
            logger.warn(
                `Live model list refresh failed for ${providerName}, using curated list: ${error instanceof Error ? error.message : String(error)}`,
                'AIService',
            );
            return staticModels;
        }
    }

    /** The cached live model list when it is still within its TTL. */
    private freshCacheEntry(providerName: string): string[] | undefined {
        const cached = this.modelCache.get(providerName);
        return cached && Date.now() - cached.ts < this.modelCacheTTL ? cached.models : undefined;
    }

    /**
     * Order live-fetched models so curated (known-good) models appear first in
     * their quality order, then any remaining live models alphabetically.
     */
    private orderLiveModels(curated: string[], live: string[]): string[] {
        const liveSet = new Set(live);
        const seen = new Set<string>();
        const ordered: string[] = [];

        for (const name of curated) {
            if (liveSet.has(name) && !seen.has(name)) {
                seen.add(name);
                ordered.push(name);
            }
        }
        const rest = live.filter(m => !seen.has(m)).sort((a, b) => a.localeCompare(b));
        return [...ordered, ...rest];
    }

    /**
     * Apply generation parameters (maxTokens / temperature) to every provider.
     */
    setModelParameters(params: { maxTokens?: number; temperature?: number }): void {
        for (const provider of this.providerMap.values()) {
            if (params.maxTokens !== undefined && provider.setMaxTokens) {
                provider.setMaxTokens(params.maxTokens);
            }
            if (params.temperature !== undefined && provider.setTemperature) {
                provider.setTemperature(params.temperature);
            }
        }
    }

    /**
     * Cleanup when service is no longer needed
     */
    cleanup(): void {
        for (const provider of this.providerMap.values()) {
            if (typeof provider.cleanup === 'function') {
                try {
                    provider.cleanup();
                } catch (error) {
                    logger.warn(
                        `Provider cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
                        'AIService',
                    );
                }
            }
        }
        this.providerMap.clear();
    }
}
