import type { HttpErrorCopy } from './error-utils';
import { AI_MODELS, API_ENDPOINTS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { AIRequestOptions } from '../types';
import type { JsonObject } from '../types/api-responses';

/**
 * Hugging Face provider implementation, speaking to HF's OpenAI-compatible
 * router (`/v1/chat/completions`). The older `api-inference` host is gone, and
 * the `/hf-inference/models/<id>` path it was replaced by no longer serves any
 * text-generation models — hf-inference hosts embeddings/classification only.
 * The router instead forwards each chat request to a partner provider that has
 * the model deployed server-side, so any model listed by `/v1/models` with a
 * live provider is usable.
 */

const HUGGINGFACE_MODELS_URL = 'https://router.huggingface.co/v1/models';

/**
 * The router only serves models that at least one partner provider has
 * deployed — a model routed to a non-serverless endpoint (or one with no
 * live provider at all) fails with one of these markers rather than a 404.
 */
function isModelChoiceError(lower: string): boolean {
    return (
        lower.includes('not supported by provider') ||
        lower.includes('hf-inference') ||
        lower.includes('non-serverless') ||
        lower.includes('model_not_available') ||
        lower.includes('not available')
    );
}

type RouterModelEntry = {
    id?: string;
    providers?: Array<{ status?: string }>;
    architecture?: { output_modalities?: string[] };
};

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
            if (message.includes('paused')) {
                return `Hugging Face: This model endpoint is paused. Try a different model, e.g. ${AI_MODELS.HUGGINGFACE}.`;
            }
            if (isModelChoiceError(message)) {
                return (
                    'Hugging Face: This model is not available on the Hugging Face router. Pick another model ' +
                    `in settings (refresh the model list) — e.g. ${AI_MODELS.HUGGINGFACE}.`
                );
            }
            return undefined;
        },
        status: {
            403: () => 'Hugging Face: Access denied. The model may be gated — accept its terms on huggingface.co.',
            404: () => `Hugging Face: Model not found: ${this._model}. Check the name on huggingface.co.`,
        },
    };

    constructor(apiKey: string, model?: string, timeout?: number) {
        // Default from AI_MODELS (verified against the router's live catalog).
        super(apiKey, model ?? AI_MODELS.HUGGINGFACE, timeout);
    }

    /**
     * Live catalog from the router, filtered to models a partner provider
     * actually serves (`status: "live"`) with text output — listing includes
     * retired and non-chat entries that would just fail at request time.
     */
    async listModels(): Promise<string[]> {
        return this.fetchModelIds(
            HUGGINGFACE_MODELS_URL,
            {
                method: 'GET',
                headers: this.createHeaders(),
            },
            'Hugging Face models request failed',
            data => {
                const list = (data as { data?: RouterModelEntry[] }).data ?? [];
                return list
                    .filter(entry => {
                        const live = (entry.providers ?? []).some(provider => provider.status === 'live');
                        const outputs = entry.architecture?.output_modalities;
                        const textOutput = !outputs || outputs.length === 0 || outputs.includes('text');
                        return live && textOutput;
                    })
                    .map(entry => entry.id);
            },
        );
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        try {
            this.requireApiKey('Hugging Face API key is required. Get one at huggingface.co/settings/tokens');

            // Validate model name format
            if (!this._model?.includes('/')) {
                throw new Error(`Invalid model format: ${this._model}. Use format: owner/model-name`);
            }

            // The shared helper applies this provider's timeout on top of any
            // caller-supplied signal, and labels a timeout with the provider name.
            const response = await this.fetchGeneration(
                API_ENDPOINTS.HUGGINGFACE,
                {
                    method: 'POST',
                    headers: this.createHeaders(),
                    body: JSON.stringify(this.createRequestBody(prompt, options)),
                },
                options,
            );

            await this.handleAPIError(response);

            const data = (await response.json()) as JsonObject;
            this.reportFinishReason(this.openAIFinishReason(data), options);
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
            throw new Error(`Hugging Face processing failed: ${String(error)}`, { cause: error });
        }
    }

    protected createHeaders(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
        };
    }

    protected createRequestBody(prompt: string, options?: AIRequestOptions): JsonObject {
        // OpenAI-compatible chat body via the shared helper — the router has
        // no legacy `inputs`/`parameters` pipeline endpoint anymore.
        return this.openAIChatBody(prompt, options);
    }

    protected extractContent(response: Record<string, unknown>): string {
        const choices = response?.choices as Array<{ message?: { content?: unknown } }> | undefined;
        const content = choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.trim().length > 0) {
            return content.trim();
        }
        throw new Error('Invalid response format from Hugging Face API');
    }
}
