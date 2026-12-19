import { YouTubePluginSettings } from './types';
import { errorMessage, logger } from './services/logger';

/**
 * Secure configuration service for API key management
 *
 * DESIGN:
 * - API keys are stored in plaintext inside the plugin's local data.json.
 *   The user fully controls that file locally; this mirrors how every other
 *   Obsidian plugin stores credentials and avoids the false security of a
 *   reversible in-renderer "obfuscation" scheme. (Versions before 2.2 XOR-
 *   obfuscated keys; 2.2 migrated those values to plaintext on load.)
 * - Optional environment-variable resolution for users who prefer not to
 *   persist keys to disk.
 * - Input masking + format validation for the settings UI.
 */

const MIN_API_KEY_LENGTH = 20;
const MAX_API_KEY_LENGTH = 400;
/** localStorage key older versions wrote API-key bookkeeping under. */
export const LEGACY_KEY_METADATA_STORAGE_KEY = 'ytc_api_keys_meta';

export type ApiKeyName = 'geminiApiKey' | 'groqApiKey' | 'ollamaApiKey' | 'huggingFaceApiKey' | 'openRouterApiKey';

/** Values a user might paste while following an outdated tutorial. */
const PLACEHOLDER_PATTERNS = ['your-api-key-here', 'your_key_here', 'placeholder', 'example-key', 'xxx', '<insert>'];

export class SecureConfigService {
    constructor(private settings: YouTubePluginSettings) {}

    /**
     * Get an API key: the stored plaintext value, or the environment variable
     * (`${PREFIX}_GEMINI_API_KEY` etc.) when nothing is stored.
     */
    getApiKey(keyType: ApiKeyName): string {
        const rawKey = this.settings[keyType];
        return rawKey || this.getFromEnvironment(keyType);
    }

    /**
     * Store an API key. Keys are kept in plaintext (see file header); this
     * validates the format and returns the trimmed value for storage.
     */
    setApiKey(keyType: ApiKeyName, apiKey: string): string {
        const trimmedKey = apiKey.trim();

        if (trimmedKey.length < MIN_API_KEY_LENGTH) {
            throw new Error(`API key is too short (minimum ${MIN_API_KEY_LENGTH} characters)`);
        }
        if (trimmedKey.length > MAX_API_KEY_LENGTH) {
            throw new Error(`API key is too long (maximum ${MAX_API_KEY_LENGTH} characters)`);
        }

        const lowerKey = trimmedKey.toLowerCase();
        if (PLACEHOLDER_PATTERNS.some(pattern => lowerKey.includes(pattern))) {
            throw new Error('This appears to be a placeholder API key. Please enter your actual API key.');
        }

        return trimmedKey;
    }

    /** Get masked API key for UI display */
    getMaskedApiKey(keyType: ApiKeyName): string {
        const rawKey = this.getApiKey(keyType);
        if (!rawKey) {
            return 'Not set';
        }
        return this.maskKey(rawKey);
    }

    /**
     * True when the value looks like the masked form of a key — such a string
     * can never be a real credential, so edits producing one are no-ops.
     */
    isMaskedValue(value: string): boolean {
        return value.includes('*') && value.length >= 12;
    }

    /** Clear an API key */
    clearApiKey(keyType: ApiKeyName): void {
        this.settings[keyType] = '';
    }

    /** Clear all API keys */
    clearAllApiKeys(): void {
        for (const keyType of [
            'geminiApiKey',
            'groqApiKey',
            'ollamaApiKey',
            'huggingFaceApiKey',
            'openRouterApiKey',
        ] as const) {
            this.clearApiKey(keyType);
        }
    }

    private maskKey(apiKey: string): string {
        if (apiKey.length < 12) return '***';
        return `${apiKey.substring(0, 8)}${'*'.repeat(Math.max(8, apiKey.length - 12))}${apiKey.substring(apiKey.length - 4)}`;
    }

    /**
     * Get API key from environment variables.
     * Requires the user to set them before launching Obsidian (desktop only).
     */
    private getFromEnvironment(keyType: ApiKeyName): string {
        if (!this.settings.useEnvironmentVariables) {
            return '';
        }

        const prefix = this.settings.environmentPrefix || 'YTC';
        const envVarName = `${prefix}_${keyType.toUpperCase().replace('APIKEY', '_API_KEY')}`;

        try {
            if (typeof process !== 'undefined' && process.env) {
                return process.env[envVarName] ?? '';
            }
        } catch {
            // Non-desktop environment — fall through to empty.
        }

        return '';
    }

    /**
     * Delete the localStorage entry older versions used for key bookkeeping
     * (field names + timestamps, never key material). Nothing reads it any more.
     * Idempotent; a storage error is logged, never thrown.
     */
    // Older versions wrote this entry to the browser-wide localStorage, not the vault's
    // slice (`App#saveLocalStorage`), so it has to be removed from there.
    static removeLegacyKeyMetadata(storage: Pick<Storage, 'removeItem'> = window.localStorage): void {
        try {
            storage.removeItem(LEGACY_KEY_METADATA_STORAGE_KEY);
        } catch (error) {
            logger.warn('Could not remove legacy API-key metadata from localStorage', 'SecureConfig', {
                error: errorMessage(error),
            });
        }
    }
}
