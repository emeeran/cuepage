import { AIProvider, AIRequestOptions } from '../types';
import {
    MODEL_LIST_TIMEOUT_MS,
    REQUEST_TIMEOUT_MS,
    createAbortSignal,
    describeEndpointHost,
    describeHttpFailure,
    extractRemoteMessage,
    HttpErrorCopy,
    isNetworkFailure,
    isTimeoutAbort,
    sanitizeRemoteMessage,
} from './error-utils';
import type { JsonObject } from '../types/api-responses';
import { httpRequest, type HttpRequest, type HttpResponse } from '../services/http';

/**
 * Base AI provider interface and abstract implementation
 */

export abstract class BaseAIProvider implements AIProvider {
    abstract readonly name: string;
    protected _model: string;
    /** Hard ceiling for a generation request (see `requestSignal`). */
    protected _timeout: number = REQUEST_TIMEOUT_MS;
    protected _maxTokens: number = 8192; // Default max tokens
    protected _temperature: number = 0.5; // Default temperature

    get model(): string {
        return this._model;
    }

    get timeout(): number {
        return this._timeout;
    }

    get maxTokens(): number {
        return this._maxTokens;
    }

    get temperature(): number {
        return this._temperature;
    }

    setModel(model: string): void {
        this._model = model;
    }

    setTimeout(timeout: number): void {
        this._timeout = timeout;
    }

    setMaxTokens(maxTokens: number): void {
        this._maxTokens = maxTokens;
    }

    setTemperature(temperature: number): void {
        this._temperature = temperature;
    }

    protected constructor(
        protected apiKey: string,
        initialModel?: string,
        timeout?: number,
    ) {
        // Note: API key validation is now optional - some providers (like Ollama) don't require it
        this._model = initialModel ?? '';
        if (timeout) {
            this._timeout = timeout;
        }
    }

    /**
     * Effective generation params for THIS request: a per-request override wins,
     * otherwise the provider's configured value applies. Overrides are never
     * written back to the instance — providers are shared singletons, so storing
     * them would leak one run's settings into every later run.
     */
    protected effectiveMaxTokens(options?: AIRequestOptions): number {
        const requested = options?.maxTokens;
        return typeof requested === 'number' && Number.isFinite(requested) && requested > 0
            ? Math.floor(requested)
            : this._maxTokens;
    }

    /** Per-request temperature override, falling back to the configured value. */
    protected effectiveTemperature(options?: AIRequestOptions): number {
        const requested = options?.temperature;
        return typeof requested === 'number' && Number.isFinite(requested) ? requested : this._temperature;
    }

    /**
     * Process a prompt and return the response
     */
    abstract process(prompt: string, options?: AIRequestOptions): Promise<string>;

    /**
     * Validate API response structure
     */
    protected validateResponse(response: JsonObject, requiredPath: string[]): boolean {
        let current: unknown = response;
        for (const key of requiredPath) {
            if (!current || typeof current !== 'object' || !(key in current)) {
                return false;
            }
            current = (current as Record<string, unknown>)[key];
        }
        return current !== null && current !== undefined;
    }

    /**
     * Safely parse JSON response without throwing
     */
    protected async safeJsonParse(response: HttpResponse): Promise<JsonObject | null> {
        try {
            return (await response.json()) as JsonObject;
        } catch {
            return null;
        }
    }

    /**
     * Sanitize a server-controlled message before embedding it in a thrown
     * Error (which may be rendered to the user). Delegates to the shared
     * implementation in `./error-utils` so non-provider code (error handling)
     * applies the exact same rules.
     */
    protected sanitizeRemoteMessage(message: unknown, maxLength = 200): string {
        return sanitizeRemoteMessage(message, maxLength);
    }

    /**
     * Run a generation request (`process` / `processWithImage`) under a hard
     * timeout, so a hung provider cannot pin the run forever. The caller's
     * signal still wins: an explicit cancellation propagates untouched, while a
     * timeout is rethrown as a provider-labelled Error (same shape as
     * `fetchWithTimeout`) instead of a bare abort.
     */
    protected async fetchGeneration(
        url: string,
        init: HttpRequest,
        options?: AIRequestOptions,
        timeoutMsOverride?: number,
    ): Promise<HttpResponse> {
        const timeoutMs = timeoutMsOverride ?? this.requestTimeoutMs;
        try {
            return await httpRequest(url, {
                ...init,
                signal: createAbortSignal({ timeoutMs, signal: options?.signal }),
            });
        } catch (error) {
            if (isTimeoutAbort(error)) {
                if (options?.signal?.aborted === true) {
                    throw error; // caller cancellation stays untouched
                }
                throw new Error(
                    `${this.name}: request timed out after ${timeoutMs}ms. Try again or use a shorter video.`,
                    { cause: error },
                );
            }
            if (isNetworkFailure(error)) {
                throw new Error(
                    `${this.name}: network error reaching ${describeEndpointHost(url)} — check your internet connection.`,
                    { cause: error },
                );
            }
            throw error;
        }
    }

    /** Timeout applied to generation requests (the provider's `_timeout`). */
    protected get requestTimeoutMs(): number {
        return this._timeout > 0 ? this._timeout : REQUEST_TIMEOUT_MS;
    }

    /**
     * Run a bounded request (model lists and other auxiliary calls): a hard
     * timeout always applies, and timeout/network failures are rethrown as a
     * plain, provider-labelled Error so callers treat them like any other
     * failure rather than an unhandled abort.
     */
    protected async fetchWithTimeout(
        url: string,
        init: HttpRequest,
        context: string,
        timeoutMs = MODEL_LIST_TIMEOUT_MS,
    ): Promise<HttpResponse> {
        try {
            return await httpRequest(url, {
                ...init,
                signal: createAbortSignal({ timeoutMs, signal: init.signal }),
            });
        } catch (error) {
            const reason = isTimeoutAbort(error)
                ? `timed out after ${timeoutMs}ms`
                : this.describeRequestFailure(error);
            throw new Error(`${context}: ${reason}`, { cause: error });
        }
    }

    private describeRequestFailure(error: unknown): string {
        if (error instanceof Error && error.message) {
            return sanitizeRemoteMessage(error.message, 120) || 'request failed';
        }
        return 'request failed';
    }

    /**
     * What this provider adds to the shared HTTP-error rules (key / billing
     * links, provider-specific statuses). See `describeHttpFailure`.
     */
    protected readonly httpErrorCopy: HttpErrorCopy = {};

    /**
     * Turn a non-2xx response into the one user-facing Error every provider
     * throws. A no-op for an OK response, so callers can simply
     * `await this.handleAPIError(response)` after every request.
     */
    protected async handleAPIError(response: HttpResponse): Promise<void> {
        if (response.ok) return;
        const body = await this.safeJsonParse(response);
        throw new Error(
            describeHttpFailure(
                { provider: this.name, status: response.status, remoteMessage: extractRemoteMessage(body), body },
                this.httpErrorCopy,
            ),
        );
    }

    /**
     * Create request headers
     */
    protected abstract createHeaders(): Record<string, string>;

    /**
     * Create request body. `options` carries this request's generation params —
     * implementations must not store them on the instance.
     */
    protected abstract createRequestBody(prompt: string, options?: AIRequestOptions): object;

    /**
     * Throw when no API key is configured. The copy is the caller's so each
     * client keeps its own actionable message.
     */
    protected requireApiKey(message: string): void {
        if (!this.apiKey || this.apiKey.trim().length === 0) {
            throw new Error(message);
        }
    }

    /**
     * OpenAI-compatible chat body shared by Groq, OpenRouter and Hugging Face.
     * Only the system prompt (if any) differs between them.
     */
    protected openAIChatBody(prompt: string, options?: AIRequestOptions, systemPrompt?: string): JsonObject {
        return {
            model: this._model,
            messages: [
                ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
                { role: 'user', content: prompt },
            ],
            temperature: this.effectiveTemperature(options),
            max_tokens: this.effectiveMaxTokens(options),
            stream: false,
        };
    }

    /**
     * Report a reply that stopped at the output-token limit. `reason` is the
     * provider's own stop reason; only the "ran out of tokens" values count.
     */
    protected reportFinishReason(reason: unknown, options?: AIRequestOptions): void {
        if (typeof reason === 'string' && /^(length|max_tokens)$/i.test(reason)) {
            options?.onOutputTruncated?.();
        }
    }

    /** `choices[0].finish_reason` of an OpenAI-compatible response. */
    protected openAIFinishReason(response: JsonObject): unknown {
        const choices = response.choices as Array<{ finish_reason?: unknown }> | undefined;
        return choices?.[0]?.finish_reason;
    }

    /**
     * Extract `choices[0].message.content` from an OpenAI-compatible response.
     * Default for providers whose API speaks that shape; providers with a
     * different response shape (Gemini, Ollama) or stricter semantics
     * (Hugging Face) override this.
     */
    protected extractContent(response: JsonObject): string {
        const choices = response.choices as Array<{ message?: { content?: string } }> | undefined;
        const content = choices?.[0]?.message?.content;
        return content ? content.trim() : '';
    }

    /**
     * Shared tail for provider `listModels()`: bounded fetch, ok-check, JSON
     * parse, then the provider's own `pick` extracts (and may filter) the id
     * strings before the shared type/emptiness filter applies.
     */
    protected async fetchModelIds(
        url: string,
        init: HttpRequest,
        context: string,
        pick: (data: JsonObject) => Array<string | undefined>,
    ): Promise<string[]> {
        const response = await this.fetchWithTimeout(url, init, context);
        if (!response.ok) {
            throw new Error(`${context}: ${response.status}`);
        }
        const data = (await response.json()) as JsonObject;
        return pick(data).filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
}
