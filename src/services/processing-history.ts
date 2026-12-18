/**
 * Processing history service
 * Tracks processed videos to prevent re-processing and enable history-based features.
 * Persists to plugin data via the main plugin's loadData/saveData mechanism.
 */

import { OutputFormat } from '../types';
import { Plugin } from 'obsidian';
import { errorMessage, logger } from './logger';

export interface HistoryEntry {
    videoId: string;
    title: string;
    url: string;
    format: OutputFormat;
    provider: string;
    model: string;
    filePath: string;
    processedAt: string; // ISO date
    channelName?: string;
    duration?: number;
}

const MAX_HISTORY_ENTRIES = 200;
/**
 * data.json key the history lives under. Exported so `saveSettings` can carry
 * the on-disk history forward instead of writing a stale copy over it.
 */
export const PROCESSING_HISTORY_KEY = 'ytc-processing-history';
const STORAGE_KEY = PROCESSING_HISTORY_KEY;

/** The history array in a plugin-data object; anything else reads as empty. */
function historyIn(data: Record<string, unknown> | null): HistoryEntry[] {
    const stored = data?.[STORAGE_KEY];
    return Array.isArray(stored) ? (stored as HistoryEntry[]) : [];
}

/**
 * `newer` first, then every `older` entry it does not supersede (same video and
 * format), capped at MAX_HISTORY_ENTRIES — the same rules add() applies.
 */
function mergeHistory(newer: HistoryEntry[], older: HistoryEntry[]): HistoryEntry[] {
    const seen = new Set(newer.map(e => `${e.videoId}\u0000${e.format}`));
    const kept = older.filter(e => !seen.has(`${e.videoId}\u0000${e.format}`));
    return [...newer, ...kept].slice(0, MAX_HISTORY_ENTRIES);
}

/**
 * Serializes every data.json read-modify-write cycle performed here.
 *
 * `loadData()` / `saveData()` round-trip the *whole* plugin data file, so two
 * concurrent cycles can interleave as read → read → write → write and the
 * loser's write silently reverts the winner's changes (a history write landing
 * after a settings write would resurrect stale settings). Chaining a shared
 * promise makes each cycle run to completion before the next one starts.
 */
let writeLock: Promise<void> = Promise.resolve();

/**
 * Enqueue `task` on the plugin-data lock. Exported so any other writer of
 * plugin data (e.g. the plugin's `saveSettings`) can join the same queue
 * instead of racing it.
 */
export function withPluginDataLock<T>(task: () => Promise<T>): Promise<T> {
    const run = writeLock.then(task, task);
    // Keep the chain alive regardless of success/failure of this task.
    writeLock = run.then(
        () => undefined,
        () => undefined,
    );
    return run;
}

/**
 * Manages processing history for the plugin
 */
export class ProcessingHistoryService {
    private entries: HistoryEntry[] = [];
    private plugin: Plugin;
    private loadingPromise?: Promise<void>;
    /**
     * True while the on-disk history has never been read successfully. `entries`
     * is then only what this session added, so a save must merge with the file
     * rather than replace it — otherwise one failed read wipes the history.
     */
    private unread = true;

    constructor(plugin: Plugin) {
        this.plugin = plugin;
        // Kick off loading immediately; callers can also await loadAsync().
        this.loadingPromise = this.loadAsync();
    }

    /**
     * Load history from plugin data. Memoized so the load runs once even if the
     * constructor and the plugin's onload both trigger it, and so that add() can
     * safely await completion before writing. A failed load is not memoized: the
     * next call (e.g. the next add()) tries again.
     */
    async loadAsync(): Promise<void> {
        this.loadingPromise ??= this.performLoad();
        return this.loadingPromise;
    }

    private async performLoad(): Promise<void> {
        try {
            await withPluginDataLock(async () => {
                const data = (await this.plugin.loadData()) as Record<string, unknown> | null;
                // Keep anything added while an earlier load was failing.
                this.entries = mergeHistory(this.entries, historyIn(data));
                this.unread = false;
            });
        } catch (error) {
            logger.error('Could not load processing history — will retry before the next write', 'ProcessingHistory', {
                error: errorMessage(error),
            });
            this.loadingPromise = undefined; // let the next loadAsync() retry
        }
    }

    /**
     * Save history to plugin data
     */
    private async save({ replace = false } = {}): Promise<void> {
        try {
            await withPluginDataLock(async () => {
                const data = ((await this.plugin.loadData()) as Record<string, unknown> | null) ?? {};
                if (this.unread && !replace) {
                    // History was never read: fold this session's entries into the file's.
                    this.entries = mergeHistory(this.entries, historyIn(data));
                }
                this.unread = false;
                data[STORAGE_KEY] = this.entries;
                await this.plugin.saveData(data);
            });
        } catch (error) {
            // Best-effort: a history write must never fail a run, but don't hide it either.
            logger.warn('Failed to persist processing history', 'ProcessingHistory', {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    /**
     * Add a new history entry
     */
    async add(entry: Omit<HistoryEntry, 'processedAt'>): Promise<void> {
        // Ensure the in-memory entries have been loaded before we read-modify-write,
        // otherwise an early add() could persist an empty history over the real one.
        await this.loadAsync();

        const fullEntry: HistoryEntry = {
            ...entry,
            processedAt: new Date().toISOString(),
        };

        // Remove any existing entry for the same video+format
        this.entries = this.entries.filter(e => !(e.videoId === entry.videoId && e.format === entry.format));

        // Prepend (newest first)
        this.entries.unshift(fullEntry);

        // Trim to max size
        if (this.entries.length > MAX_HISTORY_ENTRIES) {
            this.entries = this.entries.slice(0, MAX_HISTORY_ENTRIES);
        }

        await this.save();
    }

    /**
     * Find a previously processed entry for a video
     */
    find(videoId: string, format?: OutputFormat): HistoryEntry | undefined {
        if (format) {
            return this.entries.find(e => e.videoId === videoId && e.format === format);
        }
        return this.entries.find(e => e.videoId === videoId);
    }

    /**
     * Check if a video has been processed before
     */
    hasBeenProcessed(videoId: string): boolean {
        return this.entries.some(e => e.videoId === videoId);
    }

    /**
     * Get all history entries (newest first)
     */
    getAll(): HistoryEntry[] {
        return [...this.entries];
    }

    /**
     * Get recent entries
     */
    getRecent(count = 10): HistoryEntry[] {
        return this.entries.slice(0, count);
    }

    /**
     * Clear all history
     */
    async clear(): Promise<void> {
        this.entries = [];
        await this.save({ replace: true }); // a deliberate wipe: never merge the old history back
    }
}
