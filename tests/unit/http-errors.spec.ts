/**
 * Provider HTTP failures → user-facing messages.
 *
 * One formatter (`describeHttpFailure`) owns the copy for every provider; a
 * provider contributes only its own links and genuinely provider-specific
 * statuses. These specs pin the shared rules, then drive every real provider
 * client through a failed response to check what the user would read.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { describeHttpFailure, extractRemoteMessage, isQuotaMessage, type HttpFailure } from '../../src/ai/error-utils';
import { GeminiProvider } from '../../src/ai/gemini';
import { GroqProvider } from '../../src/ai/groq';
import { OpenRouterProvider } from '../../src/ai/openrouter';
import { HuggingFaceProvider } from '../../src/ai/huggingface';
import { OllamaProvider } from '../../src/ai/ollama';
import { OllamaCloudProvider } from '../../src/ai/ollama-cloud';

const failure = (status: number, remoteMessage = '', body: unknown = null): HttpFailure => ({
    provider: 'Acme',
    status,
    remoteMessage,
    body,
});

describe('extractRemoteMessage', () => {
    it.each([
        [{ error: { message: 'nested' } }, 'nested'],
        [{ error: 'flat string' }, 'flat string'],
        [{ message: 'top level' }, 'top level'],
        [{ detail: 'fastapi style' }, 'fastapi style'],
        [{}, ''],
        [null, ''],
        ['not an object', ''],
    ])('reads %j', (body, expected) => {
        expect(extractRemoteMessage(body)).toBe(expected);
    });

    it('sanitizes what the server sent: newlines, control characters and length', () => {
        const message = extractRemoteMessage({ error: { message: `line one\nline two\u0007${'x'.repeat(500)}` } });
        expect(message).not.toMatch(/[\n\u0007]/);
        expect(message.startsWith('line one line two')).toBe(true);
        expect(message.length).toBeLessThanOrEqual(200);
    });
});

describe('describeHttpFailure — shared rules', () => {
    it.each([
        [400, 'Acme: Invalid request. Check the model configuration.'],
        [401, 'Acme: Invalid or expired API key. Check it in the plugin settings.'],
        [402, 'Acme: Out of credits, or this model needs a paid plan.'],
        [403, 'Acme: Access denied. Your API key may not have access to this model.'],
        [404, 'Acme: Model not found. Check the model name.'],
        [429, 'Acme: API limit reached.'],
        [500, 'Acme: Service temporarily unavailable (HTTP 500). Try again shortly.'],
        [503, 'Acme: Service temporarily unavailable (HTTP 503). Try again shortly.'],
        [418, 'Acme: Request failed (HTTP 418).'],
    ])('HTTP %i with an empty body', (status, expected) => {
        expect(describeHttpFailure(failure(status))).toBe(expected);
    });

    it('keeps the server detail where it helps (400, unknown statuses)', () => {
        expect(describeHttpFailure(failure(400, 'temperature must be <= 2'))).toBe(
            'Acme: Invalid request: temperature must be <= 2. Check the model configuration.',
        );
        expect(describeHttpFailure(failure(418, 'short and stout'))).toBe(
            'Acme: Request failed (HTTP 418): short and stout.',
        );
    });

    it.each([400, 403, 500, 503])('recognises a quota message whatever status it arrives with (%i)', status => {
        expect(describeHttpFailure(failure(status, 'Quota exceeded for metric x, limit: 0. Retry in 30s'))).toBe(
            'Acme: Free tier quota exhausted. Retry in 30s. Upgrade your plan or wait for quota reset.',
        );
    });

    it('recognises running out of credits and points at the billing page', () => {
        expect(describeHttpFailure(failure(403, 'Insufficient credits'), { billingUrl: 'acme.dev/billing' })).toBe(
            'Acme: Out of credits, or this model needs a paid plan. Add credits at acme.dev/billing.',
        );
    });

    it('treats 401 as the key and 404 as the model, whatever the body says', () => {
        expect(describeHttpFailure(failure(401, 'quota exceeded, insufficient credits'))).toContain(
            'Invalid or expired API key',
        );
        expect(describeHttpFailure(failure(404, 'rate limit'))).toContain('Model not found');
    });

    it('adds the provider key page to auth failures', () => {
        expect(describeHttpFailure(failure(401), { keysUrl: 'acme.dev/keys' })).toBe(
            'Acme: Invalid or expired API key. Check it in the plugin settings or at acme.dev/keys.',
        );
    });

    it('lets a provider override a status, and falls through when the override declines', () => {
        const copy = {
            status: { 503: (f: HttpFailure) => (f.remoteMessage ? `custom: ${f.remoteMessage}` : undefined) },
        };
        expect(describeHttpFailure(failure(503, 'warming up'), copy)).toBe('custom: warming up');
        expect(describeHttpFailure(failure(503), copy)).toContain('Service temporarily unavailable');
    });

    it('runs the catch-all override before anything else', () => {
        const copy = { any: () => 'moved', status: { 429: () => 'never' } };
        expect(describeHttpFailure(failure(429, 'rate limit'), copy)).toBe('moved');
    });

    it('classifies usage-limit wording', () => {
        for (const text of ['Rate limit reached', 'RESOURCE_EXHAUSTED', 'Too Many Requests', 'tokens per minute']) {
            expect(isQuotaMessage(text)).toBe(true);
        }
        expect(isQuotaMessage('model not found')).toBe(false);
    });
});

describe('every provider, through a real failed response', () => {
    const KEY = 'test-api-key-1234567890';

    function respondWith(status: number, body: unknown = {}): void {
        global.fetch = jest.fn(async () => ({
            ok: false,
            status,
            statusText: 'Bad\nThing',
            json: async () => body,
            headers: new Headers({ 'content-type': 'application/json' }),
        })) as unknown as typeof fetch;
    }

    async function messageFrom(provider: { process(prompt: string): Promise<string> }): Promise<string> {
        try {
            await provider.process('prompt');
        } catch (error) {
            return (error as Error).message;
        }
        throw new Error('expected the request to fail');
    }

    afterEach(() => {
        delete (global as { fetch?: unknown }).fetch;
    });

    it.each([
        ['Gemini', () => new GeminiProvider(KEY), 'aistudio.google.com/apikey'],
        ['Groq', () => new GroqProvider(KEY), 'console.groq.com/keys'],
        ['OpenRouter', () => new OpenRouterProvider(KEY), 'openrouter.ai/keys'],
        ['Hugging Face', () => new HuggingFaceProvider(KEY), 'huggingface.co/settings/tokens'],
        ['Ollama Cloud', () => new OllamaCloudProvider(KEY), 'ollama.com/settings'],
    ])('%s: a 401 names the provider and links its key page', async (_name, make, keysUrl) => {
        respondWith(401);
        const provider = make();
        const message = await messageFrom(provider);
        expect(message.startsWith(`${provider.name}: Invalid or expired API key`)).toBe(true);
        expect(message).toContain(keysUrl);
    });

    it.each([
        ['Groq', () => new GroqProvider(KEY), 'console.groq.com/settings/billing'],
        ['OpenRouter', () => new OpenRouterProvider(KEY), 'openrouter.ai/credits'],
        ['Hugging Face', () => new HuggingFaceProvider(KEY), 'huggingface.co/settings/billing'],
    ])('%s: a 402 says out of credits and links billing', async (_name, make, billingUrl) => {
        respondWith(402, {});
        const message = await messageFrom(make());
        expect(message).toContain('Out of credits');
        expect(message).toContain(billingUrl);
    });

    it.each([
        ['Gemini', () => new GeminiProvider(KEY)],
        ['Groq', () => new GroqProvider(KEY)],
        ['OpenRouter', () => new OpenRouterProvider(KEY)],
        ['Hugging Face', () => new HuggingFaceProvider(KEY)],
        ['Ollama Cloud', () => new OllamaCloudProvider(KEY)],
    ])('%s: a 429 reads as a rate limit with the retry time', async (_name, make) => {
        respondWith(429, { error: { message: 'Rate limit reached. Please retry in 9s' } });
        const provider = make();
        expect(await messageFrom(provider)).toBe(
            `${provider.name}: Rate limit reached. Retry in 9s. Wait a moment before retrying.`,
        );
    });

    it('Gemini: a quota error sent as 400 is reported as quota, not as bad configuration', async () => {
        respondWith(400, { error: { message: 'Quota exceeded for metric free_tier_requests, limit: 0' } });
        const message = await messageFrom(new GeminiProvider(KEY));
        expect(message).toContain('Google Gemini: Free tier quota exhausted');
        expect(message).not.toContain('model configuration');
    });

    it('Hugging Face: gated models, cold models, paused endpoints and unknown models', async () => {
        respondWith(403);
        expect(await messageFrom(new HuggingFaceProvider(KEY))).toContain('accept its terms on huggingface.co');

        respondWith(503, { error: 'Model is currently loading', estimated_time: 41.2 });
        expect(await messageFrom(new HuggingFaceProvider(KEY))).toBe(
            'Hugging Face: Model is loading. Wait 42s and try again.',
        );

        respondWith(400, { error: 'Endpoint is paused' });
        expect(await messageFrom(new HuggingFaceProvider(KEY))).toContain('endpoint is paused');

        respondWith(404);
        expect(await messageFrom(new HuggingFaceProvider(KEY, 'acme/missing'))).toContain(
            'Model not found: acme/missing',
        );
    });

    it('local Ollama: an unknown model gets the pull command; a server error keeps its body', async () => {
        respondWith(404);
        expect(await messageFrom(new OllamaProvider('', 'llama3', undefined, 'http://localhost:11434'))).toContain(
            'ollama pull llama3',
        );

        respondWith(500, { error: 'model requires more system memory' });
        expect(await messageFrom(new OllamaProvider('', 'llama3', undefined, 'http://localhost:11434'))).toBe(
            'Ollama: model requires more system memory',
        );
    });

    it('Ollama Cloud: an unknown model is a catalog miss, never "ollama pull"', async () => {
        respondWith(404);
        const message = await messageFrom(new OllamaCloudProvider(KEY, 'not-a-model'));
        expect(message).toBe('Ollama Cloud: Model not found: not-a-model. Pick a model from the Ollama Cloud catalog.');
        expect(message).not.toContain('ollama pull');
    });

    it('never echoes raw server text: statusText and bodies are sanitized', async () => {
        respondWith(418, { error: { message: 'evil\nsecond line\u0000' } });
        const message = await messageFrom(new GroqProvider(KEY));
        expect(message).toBe('Groq: Request failed (HTTP 418): evil second line.');
    });
});
