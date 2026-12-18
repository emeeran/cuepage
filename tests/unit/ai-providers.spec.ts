/**
 * Smoke specs for the AI provider clients.
 *
 * These pin the transport contract that is easy to get wrong: credentials go in
 * HEADERS (never a URL query string), the abort signal actually reaches fetch,
 * and a failed auxiliary request comes back as a clean, provider-labelled Error.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { GeminiProvider } from '../../src/ai/gemini';
import { GroqProvider } from '../../src/ai/groq';
import { OpenRouterProvider } from '../../src/ai/openrouter';
import { OllamaProvider } from '../../src/ai/ollama';
import { OllamaCloudProvider } from '../../src/ai/ollama-cloud';
import { HuggingFaceProvider } from '../../src/ai/huggingface';
import { AI_MODELS, API_ENDPOINTS, PROVIDER_MODEL_OPTIONS } from '../../src/ai/api';
import { REQUEST_TIMEOUT_MS } from '../../src/ai/error-utils';
import type { AIRequestOptions } from '../../src/types';

type FetchMock = jest.Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<unknown>>;

const KEY = 'test-api-key-1234567890';
const PROMPT = 'Summarize this YouTube video for me.';
const PLAIN_PROMPT = 'What is 2 + 2?';

function jsonResponse(status: number, body: unknown): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        headers: new Headers(),
    } as unknown as Response;
}

const GEMINI_BODY = { candidates: [{ content: { parts: [{ text: 'gemini says hi' }] } }] };
const OPENAI_BODY = { choices: [{ message: { content: 'openai-compatible says hi' } }] };
const OLLAMA_BODY = { response: 'ollama says hi' };
const HUGGINGFACE_BODY = [{ generated_text: 'hugging face says hi' }];

/** Stub global.fetch, recording every call. */
function stubFetch(handler?: (url: string, init: RequestInit) => Response): FetchMock {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        handler ? handler(String(input), (init ?? {}) as RequestInit) : jsonResponse(200, GEMINI_BODY),
    ) as unknown as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
}

function lastCall(fetchMock: FetchMock): { url: string; init: RequestInit } {
    const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    return { url: String(call?.[0]), init: (call?.[1] ?? {}) as RequestInit };
}

/** A fetch that dies the way an aborted request does (AbortError), immediately. */
function stubAbortedFetch(): FetchMock {
    const fetchMock = jest.fn(
        () =>
            new Promise<Response>((_resolve, reject) => {
                setTimeout(() => {
                    const error = new Error('The operation was aborted.');
                    error.name = 'AbortError';
                    reject(error);
                }, 0);
            }),
    ) as unknown as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
}

/** A fetch that fails with AbortError whenever it is handed an already-aborted signal. */
function abortAwareHandler(body: unknown) {
    return (_url: string, init: RequestInit): Response => {
        if ((init.signal as AbortSignal | undefined)?.aborted) {
            throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
        }
        return jsonResponse(200, body);
    };
}

describe.each([
    ['Gemini', () => new GeminiProvider(KEY), API_ENDPOINTS.GEMINI_BASE, GEMINI_BODY],
    ['Groq', () => new GroqProvider(KEY), API_ENDPOINTS.GROQ, OPENAI_BODY],
])('%s transport', (_name, makeProvider, endpoint, body) => {
    let fetchMock: FetchMock;

    beforeEach(() => {
        fetchMock = stubFetch(() => jsonResponse(200, body));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete (global as { fetch?: unknown }).fetch;
    });

    it('sends the credential in a header, never in the URL', async () => {
        await makeProvider().process(PROMPT);

        const { url, init } = lastCall(fetchMock);
        expect(url).not.toContain('key=');
        expect(url).not.toContain(KEY);
        expect(url).toContain(endpoint);
        const headers = init.headers as Record<string, string>;
        expect(Object.values(headers).join(' ')).toContain(KEY);
    });

    it('reaches fetch with the caller-supplied abort signal, which rejects the request', async () => {
        fetchMock = stubFetch(abortAwareHandler(body));
        const controller = new AbortController();
        controller.abort();
        const options: AIRequestOptions = { signal: controller.signal };

        await expect(makeProvider().process(PROMPT, options)).rejects.toThrow(/aborted/i);

        const { init } = lastCall(fetchMock);
        expect((init.signal as AbortSignal | undefined)?.aborted).toBe(true);
    });

    it('keeps the caller in control of cancellation and adds a timeout of its own', async () => {
        const controller = new AbortController();
        await makeProvider().process(PROMPT, { signal: controller.signal });

        const signal = lastCall(fetchMock).init.signal as AbortSignal | undefined;
        expect(signal).toBeDefined();
        expect(signal?.aborted).toBe(false);

        controller.abort();
        // A combined signal (`AbortSignal.any`) forwards the caller's abort; on a
        // runtime without one the caller's signal is used directly.
        expect(signal?.aborted).toBe(true);
    });

    it('rejects with a readable error when the endpoint fails', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: 'kaboom' } }));
        await expect(makeProvider().process(PROMPT)).rejects.toThrow('Service temporarily unavailable');
    });

    it('reports a hung request as a provider-labelled timeout, not a bare abort', async () => {
        const provider = makeProvider();
        fetchMock.mockRejectedValueOnce(
            Object.assign(new Error('The operation was aborted.'), { name: 'TimeoutError' }),
        );

        await expect(provider.process(PROMPT)).rejects.toThrow(
            new RegExp(`${provider.name}: request timed out after ${REQUEST_TIMEOUT_MS}ms`),
        );
    });
});

describe('GeminiProvider', () => {
    let fetchMock: FetchMock;

    beforeEach(() => {
        fetchMock = stubFetch(() => jsonResponse(200, GEMINI_BODY));
    });

    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('includes the prompt text in the request body', async () => {
        await new GeminiProvider(KEY).process(PROMPT);

        const { url, init } = lastCall(fetchMock);
        expect(url).toBe(`${API_ENDPOINTS.GEMINI_BASE}/${AI_MODELS.GEMINI}:generateContent`);
        const body = JSON.parse(String(init.body)) as {
            contents: Array<{ parts: Array<{ text?: string; fileData?: unknown }> }>;
        };
        expect(body.contents[0]?.parts[0]?.text).toBe(PROMPT);
    });

    it('attaches the video as a fileData part for a multimodal model', async () => {
        const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        await new GeminiProvider(KEY).process(`Analyze this YouTube video: ${videoUrl}`);

        const body = JSON.parse(String(lastCall(fetchMock).init.body)) as {
            contents: Array<{ parts: Array<{ fileData?: { fileUri: string; mimeType: string } }> }>;
            systemInstruction?: { parts: Array<{ text: string }> };
        };

        expect(body.systemInstruction?.parts[0]?.text).toContain('expert video content analyzer');
        const fileData = body.contents[0]?.parts.find(part => part.fileData)?.fileData;
        expect(fileData).toEqual({ fileUri: videoUrl, mimeType: 'video/mp4' });
    });

    it.each(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-9.1-pro'])(
        'attaches the video for Gemini 3+ model %s (curated or not)',
        async model => {
            const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
            await new GeminiProvider(KEY, model).process(`Analyze this YouTube video: ${videoUrl}`);

            const body = JSON.parse(String(lastCall(fetchMock).init.body)) as {
                contents: Array<{ parts: Array<{ fileData?: { fileUri: string } }> }>;
            };
            expect(body.contents[0]?.parts.some(part => part.fileData?.fileUri === videoUrl)).toBe(true);
        },
    );

    it('does not attach a video for a text-only model', async () => {
        await new GeminiProvider(KEY, 'text-only-model').process(
            'Analyze this YouTube video: https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        );

        const body = JSON.parse(String(lastCall(fetchMock).init.body)) as {
            contents: Array<{ parts: Array<{ fileData?: unknown; text?: string }> }>;
        };
        expect(body.contents[0]?.parts.some(part => part.fileData)).toBe(false);
    });

    it('sends a plain request when the prompt is not about a video', async () => {
        await new GeminiProvider(KEY).process('What is 2 + 2?');

        const body = JSON.parse(String(lastCall(fetchMock).init.body)) as {
            contents: unknown[];
            systemInstruction?: unknown;
        };
        expect(body.systemInstruction).toBeUndefined();
        expect(body.contents).toHaveLength(1);
    });

    it('maps a 429 quota response to a quota error', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(429, { error: { message: 'free tier quota exhausted' } }));

        await expect(new GeminiProvider(KEY).process(PROMPT)).rejects.toThrow(
            'Google Gemini: Free tier quota exhausted',
        );
    });

    it('does not leak a hostile server message into the thrown error', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(400, { error: { message: `leak\n${'x'.repeat(500)}\r\n<script>alert(1)</script>` } }),
        );

        let message = '';
        try {
            await new GeminiProvider(KEY).process(PROMPT);
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
        }

        expect(message).not.toBe('');
        expect(message).not.toContain('\n');
        expect(message).not.toContain('<script>');
        expect(message.length).toBeLessThan(300);
    });
});

describe('OpenRouterProvider', () => {
    let fetchMock: FetchMock;

    beforeEach(() => {
        fetchMock = stubFetch(() => jsonResponse(200, OPENAI_BODY));
    });

    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('authorizes with a Bearer token and identifies the app', async () => {
        await new OpenRouterProvider(KEY).process(PROMPT);

        const { url, init } = lastCall(fetchMock);
        expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
        expect((init.headers as Record<string, string>)['X-Title']).toContain('YouTube');
        expect(url).not.toContain(KEY);
    });

    it('sends the selected model and generation settings', async () => {
        const provider = new OpenRouterProvider(KEY, 'anthropic/claude-3.5-sonnet');
        provider.setMaxTokens(1234);
        provider.setTemperature(0.25);

        await provider.process(PROMPT);

        const body = JSON.parse(String(lastCall(fetchMock).init.body)) as {
            model: string;
            max_tokens: number;
            temperature: number;
            messages: Array<{ role: string }>;
        };
        expect(body.model).toBe('anthropic/claude-3.5-sonnet');
        expect(body.max_tokens).toBe(1234);
        expect(body.temperature).toBe(0.25);
        expect(body.messages.map(message => message.role)).toEqual(['system', 'user']);
    });

    it('refuses to run without a key', async () => {
        await expect(new OpenRouterProvider('').process(PROMPT)).rejects.toThrow('openrouter.ai/keys');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('turns a rate-limit response into retry guidance', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(429, { error: { message: 'Rate limit exceeded: retry in 12s' } }));

        await expect(new OpenRouterProvider(KEY).process(PROMPT)).rejects.toThrow(
            'OpenRouter: Rate limit reached. Retry in 12s.',
        );
    });
});

describe('GroqProvider', () => {
    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('authorizes with a Bearer token against the chat endpoint', async () => {
        const fetchMock = stubFetch(() => jsonResponse(200, OPENAI_BODY));
        await new GroqProvider(KEY).process(PROMPT);

        const { url, init } = lastCall(fetchMock);
        expect(url).toBe(API_ENDPOINTS.GROQ);
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
        expect(url).not.toContain(KEY);
    });

    it('explains a 402 as a billing problem', async () => {
        stubFetch(() => jsonResponse(402, { error: { message: 'payment required' } }));
        await expect(new GroqProvider(KEY).process(PROMPT)).rejects.toThrow('paid plan');
    });
});

describe.each([
    {
        name: 'Gemini',
        make: () => new GeminiProvider(KEY),
        body: GEMINI_BODY,
        read: (body: Record<string, any>) => ({
            maxTokens: body.generationConfig?.maxOutputTokens,
            temperature: body.generationConfig?.temperature,
        }),
    },
    {
        name: 'Groq',
        make: () => new GroqProvider(KEY),
        body: OPENAI_BODY,
        read: (body: Record<string, any>) => ({ maxTokens: body.max_tokens, temperature: body.temperature }),
    },
    {
        name: 'OpenRouter',
        make: () => new OpenRouterProvider(KEY),
        body: OPENAI_BODY,
        read: (body: Record<string, any>) => ({ maxTokens: body.max_tokens, temperature: body.temperature }),
    },
    {
        name: 'Ollama',
        make: () => new OllamaProvider(),
        body: OLLAMA_BODY,
        read: (body: Record<string, any>) => ({
            maxTokens: body.options?.num_predict,
            temperature: body.options?.temperature,
        }),
    },
    {
        name: 'Ollama Cloud',
        make: () => new OllamaCloudProvider(KEY),
        body: OLLAMA_BODY,
        read: (body: Record<string, any>) => ({
            maxTokens: body.options?.num_predict,
            temperature: body.options?.temperature,
        }),
    },
    {
        name: 'Hugging Face',
        make: () => new HuggingFaceProvider(KEY),
        body: HUGGINGFACE_BODY,
        read: (body: Record<string, any>) => ({
            maxTokens: body.parameters?.max_new_tokens,
            temperature: body.parameters?.temperature,
        }),
    },
])('$name per-request generation params', ({ make, body, read }) => {
    let fetchMock: FetchMock;

    beforeEach(() => {
        fetchMock = stubFetch(() => jsonResponse(200, body));
    });

    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('uses options.maxTokens / options.temperature for this request only', async () => {
        const provider = make();
        provider.setMaxTokens(1234);
        provider.setTemperature(0.25);

        await provider.process(PLAIN_PROMPT, { maxTokens: 777, temperature: 0.1 });

        expect(read(JSON.parse(String(lastCall(fetchMock).init.body)))).toEqual({ maxTokens: 777, temperature: 0.1 });
        // Providers are singletons: the override must not stick to the instance.
        expect(provider.maxTokens).toBe(1234);
        expect(provider.temperature).toBe(0.25);
    });

    it('falls back to the configured values when no override is supplied', async () => {
        const provider = make();
        provider.setMaxTokens(1234);
        provider.setTemperature(0.25);

        await provider.process(PLAIN_PROMPT);

        expect(read(JSON.parse(String(lastCall(fetchMock).init.body)))).toEqual({ maxTokens: 1234, temperature: 0.25 });
    });
});

describe('provider model lists', () => {
    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it('Gemini filters to models that support generateContent', async () => {
        const fetchMock = stubFetch(() =>
            jsonResponse(200, {
                models: [
                    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
                    { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
                    { name: 'models/no-methods' },
                ],
            }),
        );

        await expect(new GeminiProvider(KEY).listModels()).resolves.toEqual(['gemini-2.5-flash']);

        const { url, init } = lastCall(fetchMock);
        expect(url).toBe(`${API_ENDPOINTS.GEMINI_BASE}?pageSize=200`);
        expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    });

    it('Groq returns the ids of its models endpoint', async () => {
        stubFetch(() => jsonResponse(200, { data: [{ id: 'llama-3.3-70b-versatile' }, { id: '' }] }));
        await expect(new GroqProvider(KEY).listModels()).resolves.toEqual(['llama-3.3-70b-versatile']);
    });

    it('maps an aborted model-list request to a clean timeout error', async () => {
        const fetchMock = stubAbortedFetch();

        await expect(new GeminiProvider(KEY).listModels()).rejects.toThrow(
            'Gemini models request failed: timed out after 15000ms',
        );
        await expect(new GroqProvider(KEY).listModels()).rejects.toThrow(
            'Groq models request failed: timed out after 15000ms',
        );
        // When the runtime supports `AbortSignal.timeout`, every auxiliary request
        // runs under one. (jsdom does not implement it, so the timeout — and with
        // it the signal — silently disappears there; Chromium, which Obsidian runs
        // on, does implement it.)
        const supportsTimeoutSignal = typeof (AbortSignal as { timeout?: unknown }).timeout === 'function';
        for (const call of fetchMock.mock.calls) {
            if (supportsTimeoutSignal) {
                expect(call[1]?.signal).toBeDefined();
            } else {
                expect(call[1]?.signal).toBeUndefined();
            }
        }
    });

    it('maps a non-ok model-list response to an error carrying the status', async () => {
        stubFetch(() => jsonResponse(403, { error: { message: 'denied' } }));
        await expect(new OpenRouterProvider(KEY).listModels()).rejects.toThrow('OpenRouter models request failed: 403');
    });
});

describe('model catalog', () => {
    const PROVIDER_FOR_DEFAULT: Record<keyof typeof AI_MODELS, string> = {
        GEMINI: 'Google Gemini',
        GROQ: 'Groq',
        HUGGINGFACE: 'Hugging Face',
        OPENROUTER: 'OpenRouter',
        OLLAMA_CLOUD: 'Ollama Cloud',
        OLLAMA_LOCAL: 'Ollama',
    };

    it.each(Object.entries(PROVIDER_FOR_DEFAULT))('the %s default is offered in its curated list', (key, provider) => {
        const names = (PROVIDER_MODEL_OPTIONS[provider] ?? []).map(m => m.name);
        expect(names).toContain(AI_MODELS[key as keyof typeof AI_MODELS]);
    });

    it('marks every curated Gemini model as video-capable, so the YouTube URL is attached', () => {
        for (const entry of PROVIDER_MODEL_OPTIONS['Google Gemini'] ?? []) {
            expect(entry.supportsAudioVideo).toBe(true);
        }
    });

    it('never puts an OpenRouter-style `:free` id on a non-OpenRouter list', () => {
        for (const [provider, entries] of Object.entries(PROVIDER_MODEL_OPTIONS)) {
            if (provider === 'OpenRouter') continue;
            for (const entry of entries) expect(entry.name).not.toMatch(/:free$/);
        }
    });

    it('has no duplicate ids within a provider list', () => {
        for (const entries of Object.values(PROVIDER_MODEL_OPTIONS)) {
            const names = entries.map(m => m.name);
            expect(new Set(names).size).toBe(names.length);
        }
    });
});
