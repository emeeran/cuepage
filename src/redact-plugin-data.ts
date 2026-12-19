import type { YouTubePluginSettings } from './types';

/** Credential fields in plugin data, with the short label used in the redacted log. */
const SECRET_SETTING_KEYS: ReadonlyArray<[keyof YouTubePluginSettings, string]> = [
    ['geminiApiKey', 'gemini'],
    ['groqApiKey', 'groq'],
    ['ollamaApiKey', 'ollama'],
    ['huggingFaceApiKey', 'huggingFace'],
    ['openRouterApiKey', 'openRouter'],
];

/**
 * Summarize plugin data without logging a single value: which credentials are
 * set, plus the *names* (never the contents) of everything else stored.
 */
export function redactPluginData(data: unknown): Record<string, unknown> {
    if (!data || typeof data !== 'object') return {};

    const record = data as Record<string, unknown>;
    const keys: Record<string, boolean> = {};
    for (const [key, label] of SECRET_SETTING_KEYS) {
        const value = record[key];
        keys[label] = typeof value === 'string' && value.length > 0;
    }

    const known = new Set<string>(SECRET_SETTING_KEYS.map(([key]) => key as string));
    const otherKeys = Object.keys(record)
        .filter(name => !known.has(name))
        .sort();

    return {
        keys,
        useEnvironmentVariables: record['useEnvironmentVariables'] === true,
        otherKeys,
    };
}
