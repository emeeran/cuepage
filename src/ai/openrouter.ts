import type { HttpErrorCopy } from './error-utils';
import { AI_MODELS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { AIRequestOptions } from '../types';
import type { OpenAICompatibleResponse } from '../types/api-responses';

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
        this.siteUrl = 'https://github.com/user/yt-clipper';
        this.siteName = 'YouTube Clipper Obsidian Plugin';
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        try {
            if (!this.apiKey || this.apiKey.trim().length === 0) {
                throw new Error('OpenRouter API key is required. Get one at openrouter.ai/keys');
            }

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

            const data = await response.json();

            if (!this.validateResponse(data, ['choices', '0', 'message', 'content'])) {
                throw new Error('Invalid response format from OpenRouter API');
            }

            return this.extractContent(data);
        } catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(`OpenRouter processing failed: ${error}`, { cause: error });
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

    protected createRequestBody(prompt: string, options?: AIRequestOptions): any {
        return {
            model: this._model,
            messages: [
                {
                    role: 'system',
                    content:
                        'You are an expert content analyzer specializing in extracting practical value and creating actionable guides from video content. Focus on clarity, practicality, and immediate implementability.',
                },
                {
                    role: 'user',
                    content: prompt,
                },
            ],
            temperature: this.effectiveTemperature(options),
            max_tokens: this.effectiveMaxTokens(options),
            stream: false,
        };
    }

    protected extractContent(response: Record<string, unknown>): string {
        const content = (response.choices as OpenAICompatibleResponse['choices'])[0]?.message?.content;
        return content ? content.trim() : '';
    }

    /** Live-fetch available model ids from OpenRouter's /models endpoint. */
    async listModels(): Promise<string[]> {
        // The models list is public; include auth so private/free eligibility is reflected.
        const response = await this.fetchWithTimeout(
            'https://openrouter.ai/api/v1/models',
            {
                method: 'GET',
                headers: { Authorization: `Bearer ${this.apiKey}` },
            },
            'OpenRouter models request failed',
        );
        if (!response.ok) {
            throw new Error(`OpenRouter models request failed: ${response.status}`);
        }
        const data = (await response.json()) as { data?: Array<{ id?: string }> };
        return (data.data ?? []).map(m => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
}
