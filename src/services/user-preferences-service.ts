import { ModalThemeChoice, OutputFormat, PerformanceMode } from '../types';
import type { App } from 'obsidian';
import { logger } from './logger';

/**
 * User preferences service for storing and managing user-specific settings
 */

export interface UserPreferences {
    // Last used settings
    lastFormat?: OutputFormat;
    lastProvider?: string;
    lastModel?: string;
    lastPerformanceMode?: PerformanceMode;
    lastParallelProcessing?: boolean;
    lastMultimodal?: boolean;
    lastAutoFallback?: boolean;

    // User preferences
    preferredFormat?: OutputFormat;
    preferredProvider?: string;
    preferredModel?: string;
    /** The modal's Theme menu choice; absent = follow Obsidian. */
    modalTheme?: ModalThemeChoice;

    // Usage statistics
    formatUsage?: Record<OutputFormat, number>;
    providerUsage?: Record<string, number>;
}

/**
 * Migrate old format names to new format names
 */
function migrateFormatName(oldFormat: string): string | null {
    const migrationMap: Record<string, string> = {
        brief: 'executive-summary',
        'concise-summary': 'executive-summary',
        'detailed-guide': 'technical-analysis',
        'step-by-step-tutorial': 'technical-analysis',
        transcript: 'complete-transcription',
        '3c-concept': '3c-accelerated-learning',
        'accelerated-learning': '3c-accelerated-learning',
        'executive-briefing': 'executive-summary',
        custom: 'executive-summary',
    };
    return migrationMap[oldFormat] ?? null;
}

/** The two `App` methods the preferences need — Obsidian's per-vault localStorage. */
type PreferenceStorage = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>;

/** What localStorage may hold: an older version's format names, or anything a user edited in. */
type StoredPreferences = Omit<Partial<UserPreferences>, 'formatUsage' | 'lastFormat'> & {
    formatUsage?: Record<string, unknown>;
    lastFormat?: string;
};

/** The "last used" values a run may record. */
interface LastUsedSettings {
    format?: OutputFormat;
    provider?: string;
    model?: string;
    performanceMode?: PerformanceMode;
    parallelProcessing?: boolean;
    multimodal?: boolean;
    autoFallback?: boolean;
}

/** Copy the model and boolean/mode "last used" values onto the preferences (only those given). */
function applyLastUsedFlags(preferences: UserPreferences, settings: LastUsedSettings): void {
    if (settings.model) preferences.lastModel = settings.model;
    if (settings.performanceMode) preferences.lastPerformanceMode = settings.performanceMode;
    if (settings.parallelProcessing !== undefined) preferences.lastParallelProcessing = settings.parallelProcessing;
    if (settings.multimodal !== undefined) preferences.lastMultimodal = settings.multimodal;
    if (settings.autoFallback !== undefined) preferences.lastAutoFallback = settings.autoFallback;
}

export class UserPreferencesService {
    private static readonly STORAGE_KEY = 'yt-clipper-user-preferences';

    /** The vault's slice of localStorage; until one is given, preferences read as defaults and are not kept. */
    private static storage: PreferenceStorage | undefined;

    /** Keep preferences per vault, through `App#loadLocalStorage` / `App#saveLocalStorage`. */
    static useStorage(storage: PreferenceStorage): void {
        this.storage = storage;
    }
    private static readonly DEFAULT_PREFERENCES: UserPreferences = {
        formatUsage: {
            'executive-summary': 0,
            'technical-analysis': 0,
            '3c-accelerated-learning': 0,
            'atom-notes': 0,
            article: 0,
            'complete-transcription': 0,
            'quick-notes': 0,
        },
        providerUsage: {},
    };

    /** Fold renamed format names into their current keys and fill in defaults. */
    private static migratePreferences(parsed: StoredPreferences): UserPreferences {
        const migratedFormatUsage: Record<string, number> = {};
        for (const [key, value] of Object.entries(parsed.formatUsage ?? {})) {
            // Unknown keys pass through untouched — dropping them used
            // to silently reset usage counts for any format name this
            // version's map did not know about.
            const newKey = migrateFormatName(key) ?? key;
            migratedFormatUsage[newKey] = (migratedFormatUsage[newKey] ?? 0) + (value as number);
        }
        // Also migrate lastFormat if needed
        const lastFormat = parsed.lastFormat ? (migrateFormatName(parsed.lastFormat) ?? parsed.lastFormat) : undefined;
        return {
            ...this.DEFAULT_PREFERENCES,
            ...(parsed as Partial<UserPreferences>),
            formatUsage: migratedFormatUsage,
            ...(lastFormat ? { lastFormat: lastFormat as OutputFormat } : {}),
        };
    }

    /**
     * Load user preferences from storage
     */
    static loadPreferences(): UserPreferences {
        try {
            const stored: unknown = this.storage?.loadLocalStorage(this.STORAGE_KEY);
            if (stored !== null && stored !== undefined) {
                return this.migratePreferences(
                    (typeof stored === 'string' ? JSON.parse(stored) : stored) as StoredPreferences,
                );
            }
        } catch (error) {
            logger.warn(
                `User preferences could not be read, using defaults: ${error instanceof Error ? error.message : String(error)}`,
                'UserPreferences',
            );
        }
        return { ...this.DEFAULT_PREFERENCES };
    }

    /**
     * Save user preferences to storage
     */
    static savePreferences(preferences: UserPreferences): void {
        try {
            this.storage?.saveLocalStorage(this.STORAGE_KEY, preferences);
        } catch (error) {
            logger.warn(
                `User preferences could not be saved: ${error instanceof Error ? error.message : String(error)}`,
                'UserPreferences',
            );
        }
    }

    /**
     * Get a specific preference value
     */
    static getPreference<K extends keyof UserPreferences>(key: K): UserPreferences[K] {
        const preferences = this.loadPreferences();
        return preferences[key];
    }

    /**
     * Set a specific preference value
     */
    static setPreference<K extends keyof UserPreferences>(key: K, value: UserPreferences[K]): void {
        const preferences = this.loadPreferences();
        preferences[key] = value;
        this.savePreferences(preferences);
    }

    /**
     * Update last used settings
     */
    static updateLastUsed(settings: LastUsedSettings): void {
        const preferences = this.loadPreferences();

        if (settings.format) {
            preferences.lastFormat = settings.format;
            preferences.formatUsage ??= {} as Record<OutputFormat, number>;
            preferences.formatUsage[settings.format] = (preferences.formatUsage[settings.format] ?? 0) + 1;
        }

        if (settings.provider) {
            preferences.lastProvider = settings.provider;
            preferences.providerUsage ??= {};
            preferences.providerUsage[settings.provider] = (preferences.providerUsage[settings.provider] ?? 0) + 1;
        }

        applyLastUsedFlags(preferences, settings);

        this.savePreferences(preferences);
    }

    /**
     * Get smart default format based on usage patterns
     */
    static getSmartDefaultFormat(): OutputFormat {
        const preferences = this.loadPreferences();

        if (preferences.preferredFormat) {
            return preferences.preferredFormat;
        }

        const formatUsage = preferences.formatUsage ?? {};
        let maxUsage = 0;
        let mostUsedFormat: OutputFormat = 'executive-summary';

        for (const [format, count] of Object.entries(formatUsage)) {
            const countValue = typeof count === 'number' ? count : 0;
            if (countValue > maxUsage) {
                maxUsage = countValue;
                mostUsedFormat = format as OutputFormat;
            }
        }

        return mostUsedFormat;
    }

    /**
     * Get smart default provider based on usage patterns
     */
    static getSmartDefaultProvider(): string | undefined {
        const preferences = this.loadPreferences();

        if (preferences.preferredProvider) {
            return preferences.preferredProvider;
        }

        const providerUsage = preferences.providerUsage ?? {};
        let maxUsage = 0;
        let mostUsedProvider: string | undefined;

        for (const [provider, count] of Object.entries(providerUsage)) {
            if (count > maxUsage) {
                maxUsage = count;
                mostUsedProvider = provider;
            }
        }

        return mostUsedProvider;
    }

    /**
     * Get smart default performance settings
     */
    static getSmartDefaultPerformanceSettings(): {
        mode: PerformanceMode;
        parallel: boolean;
        multimodal: boolean;
        autoFallback: boolean;
    } {
        const preferences = this.loadPreferences();

        return {
            mode: preferences.lastPerformanceMode ?? 'balanced',
            parallel: preferences.lastParallelProcessing ?? false,
            multimodal: preferences.lastMultimodal ?? true,
            autoFallback: preferences.lastAutoFallback ?? true,
        };
    }
}
