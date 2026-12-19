import type { HttpErrorCopy } from './error-utils';
import { AI_MODELS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { AIRequestOptions } from '../types';
import type { JsonObject } from '../types/api-responses';

/**
 * OpenRouter API provider implementation
 * OpenRouter provides access to many models (OpenAI, Anthropic, Meta, etc.)
 * via a unified API endpoint
 */

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

export class OpenRouterProvider extends BaseAIProvider {
    readonly name = 'OpenRouter';
    protected readonly httpErrorCopy: HttpErrorCopy = {
        keysUrl: 'openrouter.ai/keys',
        billingUrl: 'openrouter.ai/credits',
    };
    private siteUrl: string;
    private siteName: string;

    constructor(apiKey: string, model?: string, timeout?: number) {
        // Default to a capable free/cheap model
        super(apiKey, model ?? AI_MODELS.OPENROUTER, timeout);
        this.siteUrl = 'https://github.com/emeeran/youtube-to-note';
        this.siteName = 'YouTube to Note';
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        try {
            this.requireApiKey('OpenRouter API key is required. Get one at openrouter.ai/keys');

            const response = await this.fetchGeneration(
                OPENROUTER_API_URL,
                {
                    method: 'POST',
                    headers: this.createHeaders(),
                    body: JSON.stringify(this.createRequestBody(prompt, options)),
                },
                options,
            );

            await this.handleAPIError(response);

            const data = (await response.json()) as JsonObject;

            if (!this.validateResponse(data, ['choices', '0', 'message', 'content'])) {
                throw new Error('Invalid response format from OpenRouter API');
            }

            this.reportFinishReason(this.openAIFinishReason(data), options);
            return this.extractContent(data);
        } catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(`OpenRouter processing failed: ${String(error)}`, { cause: error });
        }
    }

    protected createHeaders(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': this.siteUrl,
            'X-Title': this.siteName,
        };
    }

    protected createRequestBody(prompt: string, options?: AIRequestOptions): JsonObject {
        return this.openAIChatBody(
            prompt,
            options,
            'You are an expert content analyzer specializing in extracting practical value and creating actionable guides from video content. Focus on clarity, practicality, and immediate implementability.',
        );
    }

    /** Live-fetch available model ids from OpenRouter's /models endpoint. */
    async listModels(): Promise<string[]> {
        // The models list is public; include auth so private/free eligibility is reflected.
        return this.fetchModelIds(
            'https://openrouter.ai/api/v1/models',
            {
                method: 'GET',
                headers: { Authorization: `Bearer ${this.apiKey}` },
            },
            'OpenRouter models request failed',
            data => {
                const list = (data as { data?: Array<{ id?: string }> }).data ?? [];
                return list.map(m => m.id);
            },
        );
    }
}
