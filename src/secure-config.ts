import { YouTubePluginSettings } from './types';
import { logger } from './services/logger';

/**
 * Secure configuration service for API key management
 *
 * DESIGN:
 * - API keys are stored in plaintext inside the plugin's local data.json.
 *   The user fully controls that file locally; this mirrors how every other
 *   Obsidian plugin stores credentials and avoids the false security of a
 *   reversible in-renderer "obfuscation" scheme.
 * - Optional environment-variable resolution for users who prefer not to
 *   persist keys to disk.
 * - Legacy XOR-obfuscated values (written by older plugin versions) are
 *   transparently de-obfuscated on read and migrated to plaintext on load.
 * - Input masking + format validation for the settings UI.
 */

// Security constants
const SECURITY_VERSION = '1.0.0';
const OBFUSCATION_KEY_PREFIX = 'ytc_sec_';
const MIN_API_KEY_LENGTH = 20;
const MAX_API_KEY_LENGTH = 400;
/** localStorage key older versions wrote API-key bookkeeping under. */
export const LEGACY_KEY_METADATA_STORAGE_KEY = 'ytc_api_keys_meta';

/**
 * API key field names in settings
 */
export type ApiKeyName = 'geminiApiKey' | 'groqApiKey' | 'ollamaApiKey' | 'huggingFaceApiKey' | 'openRouterApiKey';

/**
 * Recovers API keys that older plugin versions stored XOR-obfuscated. New
 * keys are always written in plaintext (see file header); this exists only to
 * read — and, via {@link SecureConfigService.migrateApiKeys}, migrate — old ones.
 */
class LegacyKeyDeobfuscator {
    /**
     * Generate device-specific obfuscation key
     * Creates a unique key based on device/browser characteristics
     */
    private generateObfuscationKey(): string {
        // Use multiple factors to create a device-specific key
        const factors = [
            navigator.userAgent,
            navigator.language,
            screen.width.toString(),
            screen.height.toString(),
            // Add vault-specific factor if available
            // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- '' must fall back too
            (window as any).app?.vault?.adapter?.basePath || 'default',
        ];

        // Simple hash function to create numeric key
        let hash = 0;
        const combined = factors.join('|') + SECURITY_VERSION;
        for (let i = 0; i < combined.length; i++) {
            const char = combined.charCodeAt(i);
            hash = (hash << 5) - hash + char;
            hash = hash & hash; // Convert to 32bit integer
        }

        return OBFUSCATION_KEY_PREFIX + Math.abs(hash).toString(16);
    }

    /**
     * De-obfuscate API key
     */
    deobfuscateKey(obfuscated: string): string {
        if (!obfuscated) return '';

        try {
            const key = this.generateObfuscationKey();
            const keyBytes = this.stringToBytes(key);
            const data = atob(obfuscated);
            const dataBytes = new Array(data.length);

            for (let i = 0; i < data.length; i++) {
                dataBytes[i] = data.charCodeAt(i);
            }

            // XOR each byte with key to recover original
            const recovered = dataBytes.map((byte, i) => byte ^ keyBytes[i % keyBytes.length]!);

            return String.fromCharCode(...recovered);
        } catch (e) {
            console.warn('Failed to de-obfuscate key:', e);
            return ''; // Return empty on failure
        }
    }

    /**
     * Convert string to byte array
     */
    private stringToBytes(str: string): number[] {
        const bytes = [];
        for (let i = 0; i < str.length; i++) {
            bytes.push(str.charCodeAt(i));
        }
        return bytes;
    }
}

/**
 * API key shape checks and display masking
 */
class APIKeyValidator {
    /**
     * Validate an API key's shape: non-empty, plausible length, not a
     * placeholder. Provider prefixes are checked (as warnings, never blocking)
     * by `ValidationUtils.keyFormatWarning`.
     */
    validateKeyFormat(apiKey: string): { valid: boolean; message?: string } {
        if (!apiKey || apiKey.trim().length === 0) {
            return { valid: false, message: 'API key is empty' };
        }

        const trimmedKey = apiKey.trim();

        // Check minimum length
        if (trimmedKey.length < MIN_API_KEY_LENGTH) {
            return { valid: false, message: `API key is too short (minimum ${MIN_API_KEY_LENGTH} characters)` };
        }

        if (trimmedKey.length > MAX_API_KEY_LENGTH) {
            return { valid: false, message: `API key is too long (maximum ${MAX_API_KEY_LENGTH} characters)` };
        }

        // Check for placeholder/default values
        const placeholderPatterns = [
            'your-api-key-here',
            'your_key_here',
            'placeholder',
            'example-key',
            'xxx',
            '...',
            '<insert>',
        ];

        const lowerKey = trimmedKey.toLowerCase();
        for (const pattern of placeholderPatterns) {
            if (lowerKey.includes(pattern)) {
                return {
                    valid: false,
                    message: 'This appears to be a placeholder API key. Please enter your actual API key.',
                };
            }
        }

        return { valid: true };
    }

    /**
     * Mask API key for display (show only first 8 and last 4 characters)
     */
    maskKey(apiKey: string): string {
        if (!apiKey || apiKey.length < 12) return '***';

        const prefix = apiKey.substring(0, 8);
        const suffix = apiKey.substring(apiKey.length - 4);
        const maskedLength = Math.max(8, apiKey.length - 12);

        return `${prefix}${'*'.repeat(maskedLength)}${suffix}`;
    }
}

export class SecureConfigService {
    private settings: YouTubePluginSettings;
    private legacyKeys = new LegacyKeyDeobfuscator();
    private validator = new APIKeyValidator();

    constructor(settings: YouTubePluginSettings) {
        this.settings = settings;
    }

    /**
     * Known plaintext API-key prefixes. A value beginning with one of these is
     * always treated as plaintext (never de-obfuscated), which guarantees we
     * can never corrupt a real key.
     */
    private static readonly KNOWN_KEY_PREFIXES = ['AIza', 'gsk_', 'sk-or-v1-', 'hf_', 'sk-', 'ollama-'];

    /**
     * Heuristic: does this value look like a real (plaintext) API key?
     * Returns true for any known-prefixed key, or any non-base64 string of
     * reasonable length (covers opaque tokens like some Ollama keys).
     */
    static isLikelyPlaintextKey(value: string): boolean {
        if (!value || value.length < MIN_API_KEY_LENGTH) return false;
        if (this.KNOWN_KEY_PREFIXES.some(prefix => value.startsWith(prefix))) return true;
        // A real base64 blob *might* be a legacy-obfuscated value, so anything
        // that is NOT valid base64 is safely plaintext.
        try {
            atob(value);
            return false;
        } catch {
            return true;
        }
    }

    /**
     * Get API key with environment-variable fallback and legacy de-obfuscation.
     */
    getApiKey(
        keyType: keyof Pick<
            YouTubePluginSettings,
            'geminiApiKey' | 'groqApiKey' | 'ollamaApiKey' | 'huggingFaceApiKey' | 'openRouterApiKey'
        >,
    ): string {
        const rawKey = this.settings[keyType];

        // Return empty if no key stored
        if (!rawKey || rawKey.length === 0) {
            return this.getFromEnvironment(keyType);
        }

        // Plaintext keys are returned untouched.
        if (SecureConfigService.isLikelyPlaintextKey(rawKey)) {
            return rawKey;
        }

        // Otherwise attempt legacy de-obfuscation (values written by old versions).
        const deobfuscated = this.legacyKeys.deobfuscateKey(rawKey);
        if (deobfuscated && SecureConfigService.isLikelyPlaintextKey(deobfuscated)) {
            return deobfuscated;
        }

        // Unknown opaque value — return as-is rather than risk corrupting it.
        return rawKey;
    }

    /**
     * Delete the localStorage entry older versions used for key bookkeeping
     * (field names + timestamps, never key material). Nothing reads it any more.
     * Idempotent; a storage error is logged, never thrown.
     */
    static removeLegacyKeyMetadata(storage: Pick<Storage, 'removeItem'> = localStorage): void {
        try {
            storage.removeItem(LEGACY_KEY_METADATA_STORAGE_KEY);
        } catch (error) {
            logger.warn('Could not remove legacy API-key metadata from localStorage', 'SecureConfig', {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    /**
     * One-time migration: resolve any legacy-obfuscated keys to plaintext in
     * place so future reads are trivial and data.json is no longer mixed.
     * Returns whether any value changed.
     */
    static migrateApiKeys(settings: YouTubePluginSettings): boolean {
        const fields = ['geminiApiKey', 'groqApiKey', 'ollamaApiKey', 'huggingFaceApiKey', 'openRouterApiKey'] as const;
        const svc = new SecureConfigService(settings);
        let changed = false;
        for (const field of fields) {
            const raw = settings[field];
            if (!raw) continue;
            const resolved = svc.getApiKey(field);
            if (resolved && resolved !== raw) {
                settings[field] = resolved;
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Check a key the user is about to store and return the trimmed value; the
     * caller writes it to settings, in plaintext (see file header). Throws on an
     * empty, implausibly short/long or placeholder value.
     */
    setApiKey(apiKey: string): string {
        const trimmedKey = apiKey.trim();

        // Validate before storing
        const validation = this.validator.validateKeyFormat(trimmedKey);
        if (!validation.valid) {
            throw new Error(validation.message ?? 'Invalid API key format');
        }

        return trimmedKey;
    }

    /**
     * Get masked API key for UI display
     */
    getMaskedApiKey(keyType: ApiKeyName): string {
        const rawKey = this.getApiKey(keyType);

        if (!rawKey || rawKey.length === 0) {
            return 'Not set';
        }

        return this.validator.maskKey(rawKey);
    }

    /**
     * Check if API key is set
     */
    hasApiKey(keyType: ApiKeyName): boolean {
        const key = this.getApiKey(keyType);
        return Boolean(key && key.length > 0);
    }

    /**
     * Clear an API key securely
     */
    clearApiKey(keyType: ApiKeyName): void {
        this.settings[keyType] = '';
    }

    /**
     * Clear all API keys
     */
    clearAllApiKeys(): void {
        const keyTypes: ApiKeyName[] = [
            'geminiApiKey',
            'groqApiKey',
            'ollamaApiKey',
            'huggingFaceApiKey',
            'openRouterApiKey',
        ];

        for (const keyType of keyTypes) {
            this.clearApiKey(keyType);
        }
    }

    /**
     * Get API key from environment variables
     * Note: In Obsidian, this requires the user to set environment variables
     * before launching the application
     */
    private getFromEnvironment(keyType: string): string {
        if (!this.settings.useEnvironmentVariables) {
            return '';
        }

        const prefix = this.settings.environmentPrefix || 'YTC';
        const envVarName = `${prefix}_${keyType.toUpperCase().replace('APIKEY', '_API_KEY')}`;

        // Obsidian plugins can access process.env in desktop app
        try {
            // Try Electron/Node.js environment first
            if (typeof process !== 'undefined' && process.env) {
                return process.env[envVarName] ?? '';
            }

            // Check for window-level environment (some setups)
            if (typeof window !== 'undefined') {
                const winEnv = (window as any).env;
                if (winEnv?.[envVarName]) {
                    return winEnv[envVarName];
                }
            }
        } catch (e) {
            console.debug('Environment variable access failed:', e);
        }

        return '';
    }
}
