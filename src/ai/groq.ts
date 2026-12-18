import type { HttpErrorCopy } from './error-utils';
import { API_ENDPOINTS, AI_MODELS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { AIRequestOptions } from '../types';
import type { OpenAICompatibleResponse } from '../types/api-responses';

/**
 * Groq AI provider implementation
 */

export class GroqProvider extends BaseAIProvider {
    readonly name = 'Groq';
    protected readonly httpErrorCopy: HttpErrorCopy = {
        keysUrl: 'console.groq.com/keys',
        billingUrl: 'console.groq.com/settings/billing',
    };

    constructor(apiKey: string, model?: string, timeout?: number) {
        super(apiKey, model ?? AI_MODELS.GROQ, timeout);
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        const response = await this.fetchGeneration(
            API_ENDPOINTS.GROQ,
            {
                method: 'POST',
                headers: this.createHeaders(),
                body: JSON.stringify(this.createRequestBody(prompt, options)),
            },
            options,
        );

        await this.handleAPIError(response);

        const data = (await response.json()) as OpenAICompatibleResponse;

        if (!this.validateResponse(data as unknown as Record<string, unknown>, ['choices', '0', 'message'])) {
            throw new Error('Invalid response format from Groq API');
        }

        return this.extractContent(data as unknown as Record<string, unknown>);
    }

    protected createHeaders(): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
        };
    }

    protected createRequestBody(prompt: string, options?: AIRequestOptions): any {
        return {
            model: this.model,
            messages: [
                {
                    role: 'system',
                    content:
                        'You are an expert content analyzer specializing in extracting practical value and creating actionable guides from video content. Focus on clarity, practicality, and immediate implementability. Even with limited information, provide maximum value through structured analysis and practical recommendations.',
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

    /** Live-fetch available model ids from Groq's /models endpoint. */
    async listModels(): Promise<string[]> {
        const response = await this.fetchWithTimeout(
            'https://api.groq.com/openai/v1/models',
            {
                method: 'GET',
                headers: this.createHeaders(),
            },
            'Groq models request failed',
        );
        if (!response.ok) {
            throw new Error(`Groq models request failed: ${response.status}`);
        }
        const data = (await response.json()) as { data?: Array<{ id?: string }> };
        return (data.data ?? []).map(m => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
}
