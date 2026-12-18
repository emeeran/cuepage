import type { HttpErrorCopy } from './error-utils';
import { AI_MODELS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { AIRequestOptions } from '../types';

/**
 * Hugging Face Inference API provider implementation
 * Uses the new router endpoint (api-inference.huggingface.co is deprecated)
 */

const HUGGINGFACE_API_URL = 'https://router.huggingface.co/hf-inference/models';

export class HuggingFaceProvider extends BaseAIProvider {
    readonly name = 'Hugging Face';
    protected readonly httpErrorCopy: HttpErrorCopy = {
        keysUrl: 'huggingface.co/settings/tokens',
        billingUrl: 'huggingface.co/settings/billing',
        // Hugging Face reports model state in the message, under several statuses.
        any: ({ remoteMessage, body }) => {
            const message = remoteMessage.toLowerCase();
            const wait = Number((body as { estimated_time?: unknown } | null)?.estimated_time);
            if (message.includes('loading') || Number.isFinite(wait)) {
                return `Hugging Face: Model is loading. Wait ${Math.ceil(Number.isFinite(wait) ? wait : 20)}s and try again.`;
            }
            if (message.includes('router.huggingface.co')) {
                return 'Hugging Face: The API endpoint has moved. Please update the plugin.';
            }
            if (message.includes('paused')) {
                return 'Hugging Face: This model endpoint is paused. Try a different model, e.g. Qwen/Qwen3-8B.';
            }
            return undefined;
        },
        status: {
            403: () => 'Hugging Face: Access denied. The model may be gated — accept its terms on huggingface.co.',
            404: () => `Hugging Face: Model not found: ${this._model}. Check the name on huggingface.co.`,
        },
    };

    constructor(apiKey: string, model?: string, timeout?: number) {
        // Default to Qwen3-8B which is reliable on HuggingFace inference
        super(apiKey, model ?? AI_MODELS.HUGGINGFACE, timeout);
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        try {
            if (!this.apiKey || this.apiKey.trim().length === 0) {
                throw new Error('Hugging Face API key is required. Get one at huggingface.co/settings/tokens');
            }

            // Validate model name format
            if (!this._model?.includes('/')) {
                throw new Error(`Invalid model format: ${this._model}. Use format: owner/model-name`);
            }

            // The shared helper applies this provider's timeout on top of any
            // caller-supplied signal, and labels a timeout with the provider name.
            const response = await this.fetchGeneration(
                `${HUGGINGFACE_API_URL}/${this._model}`,
                {
                    method: 'POST',
                    headers: this.createHeaders(),
                    body: JSON.stringify(this.createRequestBody(prompt, options)),
                },
                options,
            );

            await this.handleAPIError(response);

            const data = await response.json();
            return this.extractContent(data);
        } catch (error) {
            if (error instanceof Error) {
                // Only a caller cancellation reaches this branch as an abort —
                // `fetchGeneration` already labelled its own timeouts.
                if (error.name === 'TimeoutError' || error.name === 'AbortError') {
                    throw new Error('Request cancelled.', { cause: error });
                }
                throw error;
            }
            throw new Error(`Hugging Face processing failed: ${error}`, { cause: error });
        }
    }

    protected createHeaders(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
        };
    }

    protected createRequestBody(prompt: string, options?: AIRequestOptions): any {
        return {
            inputs: prompt,
            parameters: {
                max_new_tokens: this.effectiveMaxTokens(options),
                temperature: this.effectiveTemperature(options),
                do_sample: true,
            },
            options: {
                wait_for_model: true,
                use_cache: true,
            },
        };
    }

    protected extractContent(response: Record<string, unknown>): string {
        // HuggingFace returns an array of generated texts
        if (Array.isArray(response)) {
            const text = response[0]?.generated_text as string | undefined;
            return text ? text.trim() : '';
        }

        // Some models return a single object
        if (response?.generated_text) {
            return String(response.generated_text).trim();
        }

        throw new Error('Invalid response format from Hugging Face API');
    }
}
