import { isOllamaCloudEndpoint, resolveOllamaApiBase } from '../ai/ollama';
import { createAbortSignal, MODEL_LIST_TIMEOUT_MS } from '../ai/error-utils';
import { DEFAULT_SETTINGS } from '../constants/defaults';
import { asyncListener } from '../dom';
import { errorMessage, logger } from '../services/logger';
import { httpRequest } from '../services/http';
import { CSS_PREFIX, SettingsHost, showToast } from './shared';

const DEFAULT_OLLAMA_ENDPOINT = DEFAULT_SETTINGS.ollamaEndpoint;

type ApiKeyField = 'geminiApiKey' | 'groqApiKey' | 'ollamaApiKey' | 'huggingFaceApiKey' | 'openRouterApiKey';

interface ProviderCard {
    name: string;
    icon: string;
    placeholder: string;
    key: ApiKeyField;
    validate: (key: string) => Promise<void>;
}

/** A key test: GET `url` with the key in `headers`, bounded like the model lists; non-2xx throws. */
async function checkKeyRequest(url: string, headers: Record<string, string>): Promise<void> {
    const res = await httpRequest(url, { headers, signal: createAbortSignal({ timeoutMs: MODEL_LIST_TIMEOUT_MS }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Test a key against a model-list endpoint that takes `Authorization: Bearer`. */
function bearerCheck(url: string): (key: string) => Promise<void> {
    return key => checkKeyRequest(url, { Authorization: `Bearer ${key}` });
}

/**
 * The five keyed providers, in display order. Each carries its own key test;
 * Ollama reads the endpoint at test time so an edit to it applies immediately.
 */
function providerCards(host: SettingsHost): ProviderCard[] {
    return [
        {
            name: 'Gemini',
            icon: '✦',
            placeholder: 'AIzaSy...',
            key: 'geminiApiKey',
            // Send the key as a header (matches the provider path) so it
            // cannot leak into URL-based logs.
            validate: key =>
                checkKeyRequest('https://generativelanguage.googleapis.com/v1beta/models', { 'x-goog-api-key': key }),
        },
        {
            name: 'Groq',
            icon: '⚡',
            placeholder: 'gsk_...',
            key: 'groqApiKey',
            validate: bearerCheck('https://api.groq.com/openai/v1/models'),
        },
        {
            name: 'HuggingFace',
            icon: '🤗',
            placeholder: 'hf_...',
            key: 'huggingFaceApiKey',
            validate: bearerCheck('https://huggingface.co/api/whoami-v2'),
        },
        {
            name: 'OpenRouter',
            icon: '🔀',
            placeholder: 'sk-or-...',
            key: 'openRouterApiKey',
            validate: bearerCheck('https://openrouter.ai/api/v1/models'),
        },
        {
            name: 'Ollama',
            icon: '🦙',
            placeholder: 'cloud only',
            key: 'ollamaApiKey',
            validate: async key => {
                const endpoint = host.settings.ollamaEndpoint;
                const headers: Record<string, string> = { 'Content-Type': 'application/json' };
                if (isOllamaCloudEndpoint(endpoint ?? '') && key) headers['Authorization'] = `Bearer ${key}`;
                await checkKeyRequest(`${resolveOllamaApiBase(endpoint)}/tags`, headers);
            },
        },
    ];
}

/** The "API Keys" section: one card per provider plus the Ollama endpoint. */
export function createAPISection(host: SettingsHost, parent: HTMLElement): void {
    const content = host.createSection(parent, 'API Keys', '🔑');
    providerCards(host).forEach(p => createAPIKeyCard(host, content, p));
    createEndpointCard(host, content);
}

function createEndpointCard(host: SettingsHost, content: HTMLElement): void {
    const endpointCard = content.createDiv({ cls: `${CSS_PREFIX}-api-card` });
    const epLeft = endpointCard.createDiv({ cls: `${CSS_PREFIX}-api-card-left` });
    epLeft.createSpan({ cls: `${CSS_PREFIX}-api-icon`, text: '🔗' });
    epLeft.createSpan({ cls: `${CSS_PREFIX}-api-name`, text: 'Endpoint' });
    const epInput = endpointCard.createEl('input', { cls: `${CSS_PREFIX}-api-input` });
    epInput.type = 'text';
    epInput.placeholder = DEFAULT_OLLAMA_ENDPOINT;
    epInput.value = host.settings.ollamaEndpoint || DEFAULT_OLLAMA_ENDPOINT;
    epInput.addEventListener(
        'change',
        asyncListener(async () => {
            await host.updateSetting('ollamaEndpoint', epInput.value.trim());
        }, 'Settings'),
    );
}

function createAPIKeyCard(host: SettingsHost, container: HTMLElement, opts: ProviderCard): void {
    const hasKey = Boolean(host.secureConfig.getApiKey(opts.key)?.trim());
    const card = container.createDiv({ cls: `${CSS_PREFIX}-api-card` });

    // Left: icon + name + status dot
    const left = card.createDiv({ cls: `${CSS_PREFIX}-api-card-left` });
    // Brand colour per provider lives in styles.css (`.ytc-settings-api-icon.is-<field>`).
    left.createSpan({ cls: `${CSS_PREFIX}-api-icon is-${opts.key}`, text: opts.icon });
    left.createSpan({ cls: `${CSS_PREFIX}-api-name`, text: opts.name });
    const dot = left.createSpan({ cls: `${CSS_PREFIX}-api-dot ${hasKey ? 'has-key' : 'no-key'}` });
    dot.title = hasKey ? 'Key configured' : 'No key';

    const input = createKeyInput(host, card, opts, dot);
    const actions = card.createDiv({ cls: `${CSS_PREFIX}-api-actions` });
    createEyeToggle(host, actions, input, opts.key);
    createTestButton(host, actions, opts, dot);
}

/** The masked key field; editing it stores the key unless the value is still the mask. */
function createKeyInput(host: SettingsHost, card: HTMLElement, opts: ProviderCard, dot: HTMLElement): HTMLInputElement {
    const input = card.createEl('input', { cls: `${CSS_PREFIX}-api-input` });
    input.type = 'password';
    input.autocomplete = 'off';
    input.placeholder = opts.placeholder;
    input.value = host.secureConfig.getApiKey(opts.key) ? host.secureConfig.getMaskedApiKey(opts.key) : '';
    input.addEventListener(
        'change',
        asyncListener(async () => {
            const value = input.value.trim();
            // The field is pre-filled with the masked key. HF/OpenRouter/Ollama
            // have no strict key pattern to reject a mask, so a partial edit
            // would otherwise commit the mask as the real credential.
            if (value && host.secureConfig.isMaskedValue(value)) {
                return;
            }
            await host.updateSetting(opts.key, value);
            dot.className = `${CSS_PREFIX}-api-dot ${value ? 'has-key' : 'no-key'}`;
        }, 'Settings'),
    );
    return input;
}

/** Reveal / re-mask the stored key in the input. */
function createEyeToggle(host: SettingsHost, actions: HTMLElement, input: HTMLInputElement, key: ApiKeyField): void {
    const eyeBtn = actions.createEl('button', { cls: `${CSS_PREFIX}-api-action`, text: '👁' });
    // Whether a key existed when the card was built decides what "hidden" shows.
    const hadKey = Boolean(host.secureConfig.getApiKey(key));
    let visible = false;
    eyeBtn.addEventListener('click', () => {
        visible = !visible;
        const hidden = hadKey ? host.secureConfig.getMaskedApiKey(key) : '';
        input.value = visible ? host.secureConfig.getApiKey(key) || '' : hidden;
        input.type = visible ? 'text' : 'password';
        eyeBtn.textContent = visible ? '🙈' : '👁';
    });
}

/** The ✓ button: runs the provider's key test and flashes the result. */
function createTestButton(host: SettingsHost, actions: HTMLElement, opts: ProviderCard, dot: HTMLElement): void {
    const testBtn = actions.createEl('button', { cls: `${CSS_PREFIX}-api-action`, text: '✓' });
    testBtn.title = 'Test';
    testBtn.addEventListener(
        'click',
        asyncListener(async () => {
            const key = host.secureConfig.getApiKey(opts.key);
            if (!key && opts.key !== 'ollamaApiKey') {
                showToast(`No ${opts.name} key`, 'info');
                return;
            }
            testBtn.disabled = true;
            testBtn.textContent = '…';
            try {
                await opts.validate(key);
                testBtn.textContent = '✓';
                testBtn.classList.add('is-valid');
                dot.className = `${CSS_PREFIX}-api-dot has-key`;
                showToast(`${opts.name} valid`, 'success');
            } catch (error) {
                // `validate` throws `HTTP <status>` or a network error — the key is never in the message.
                logger.warn('API key test failed', 'Settings', { provider: opts.name, error: errorMessage(error) });
                testBtn.textContent = '✗';
                testBtn.classList.add('is-error');
                showToast(`${opts.name} failed`, 'error');
            }
            window.setTimeout(() => {
                testBtn.textContent = '✓';
                testBtn.classList.remove('is-valid', 'is-error');
                testBtn.disabled = false;
            }, 2500);
        }, 'Settings'),
    );
}
