import { logger } from '../logger';

/**
 * In-memory cache with per-entry TTL, least-recently-used eviction, and two
 * bounds: an entry count and an approximate byte budget.
 *
 * A `Map` iterates in insertion order, so recency is kept by re-inserting an
 * entry whenever it is read or rewritten: the first key is always the least
 * recently used one. When either bound would be exceeded, expired entries are
 * dropped first; only then are live entries evicted, least recently used first.
 *
 * The byte budget exists because entries are uneven: a transcript can be
 * 150k characters (plus its segments), while metadata is a few hundred bytes.
 * Sizes are estimated by {@link estimateBytes} — close enough to bound memory,
 * not an exact heap measurement.
 */

interface CacheItem<T> {
    data: T;
    expiresAt: number;
    bytes: number;
}

interface CacheConfig {
    maxSize: number;
    /** Approximate upper bound on the memory held by cached values. */
    maxBytes: number;
    defaultTTL: number;
}

const DEFAULT_CONFIG: CacheConfig = {
    maxSize: 100,
    maxBytes: 16 * 1024 * 1024, // 16 MiB
    defaultTTL: 300000, // 5 minutes
};

/** Rough per-value overheads, in bytes. */
const NUMBER_BYTES = 8;
const BOOLEAN_BYTES = 4;
const OBJECT_OVERHEAD_BYTES = 16;

/**
 * Approximate the memory a value holds: strings at 2 bytes per UTF-16 code
 * unit, numbers at 8, plus a small per-object overhead and the property names.
 * Shared and cyclic references are counted once.
 */
export function estimateBytes(value: unknown, seen: Set<object> = new Set()): number {
    switch (typeof value) {
        case 'string':
            return value.length * 2;
        case 'number':
        case 'bigint':
            return NUMBER_BYTES;
        case 'boolean':
            return BOOLEAN_BYTES;
        case 'object':
            return value === null ? 0 : estimateObjectBytes(value, seen);
        default:
            return 0; // undefined, functions, symbols
    }
}

/** {@link estimateBytes} for arrays and plain objects; each object is counted once. */
function estimateObjectBytes(value: object, seen: Set<object>): number {
    if (seen.has(value)) return 0;
    seen.add(value);
    let bytes = OBJECT_OVERHEAD_BYTES;
    if (Array.isArray(value)) {
        for (const element of value) bytes += estimateBytes(element, seen);
        return bytes;
    }
    for (const [key, child] of Object.entries(value)) {
        bytes += key.length * 2 + estimateBytes(child, seen);
    }
    return bytes;
}

/** Counters for tests and diagnostics; nothing in the pipeline depends on them. */
export interface CacheMetrics {
    hits: number;
    misses: number;
    evictions: number;
    size: number;
    /** Approximate bytes held by cached values (see `estimateBytes`). */
    bytes: number;
    hitRate: number;
}

export class MemoryCacheService {
    private cache: Map<string, CacheItem<unknown>> = new Map();
    private config: CacheConfig;
    private totalBytes = 0;
    private metrics: CacheMetrics = {
        hits: 0,
        misses: 0,
        evictions: 0,
        size: 0,
        bytes: 0,
        hitRate: 0,
    };

    constructor(config: Partial<CacheConfig> = {}) {
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    get<T>(key: string): T | null {
        const item = this.cache.get(key);

        if (!item) {
            this.metrics.misses++;
            this.updateMetrics();
            return null;
        }

        if (Date.now() > item.expiresAt) {
            this.remove(key);
            this.metrics.misses++;
            this.updateMetrics();
            return null;
        }

        // Mark as most recently used.
        this.cache.delete(key);
        this.cache.set(key, item);

        this.metrics.hits++;
        this.updateMetrics();
        return item.data as T;
    }

    set<T>(key: string, data: T, ttl?: number): void {
        const expiresAt = Date.now() + (ttl ?? this.config.defaultTTL);
        const bytes = estimateBytes(key) + estimateBytes(data);

        // Rewriting a key replaces it (and makes it the most recently used).
        this.remove(key);

        // A value bigger than the whole budget is not cached at all: storing it
        // would mean evicting everything else for one entry.
        if (bytes > this.config.maxBytes) {
            logger.debug('Value exceeds the memory cache budget — not cached', 'MemoryCache', {
                key,
                bytes,
                maxBytes: this.config.maxBytes,
            });
            this.updateMetrics();
            return;
        }

        if (this.isOverBudget(bytes)) {
            this.purgeExpired();
        }
        while (this.isOverBudget(bytes)) {
            const leastRecent = this.cache.keys().next();
            if (leastRecent.done) break;
            this.remove(leastRecent.value);
            this.metrics.evictions++;
        }

        this.cache.set(key, { data, expiresAt, bytes });
        this.totalBytes += bytes;
        this.updateMetrics();
    }

    delete(key: string): boolean {
        const deleted = this.remove(key);
        this.updateMetrics();
        return deleted;
    }

    clear(): void {
        this.cache.clear();
        this.totalBytes = 0;
        this.updateMetrics();
    }

    getMetrics(): CacheMetrics {
        return { ...this.metrics };
    }

    destroy(): void {
        this.clear();
    }

    /** Would adding `incomingBytes` as one more entry break either bound? */
    private isOverBudget(incomingBytes: number): boolean {
        return this.cache.size >= this.config.maxSize || this.totalBytes + incomingBytes > this.config.maxBytes;
    }

    /** Remove an entry and release its bytes. */
    private remove(key: string): boolean {
        const item = this.cache.get(key);
        if (!item) return false;
        this.cache.delete(key);
        this.totalBytes -= item.bytes;
        return true;
    }

    /** Drop every expired entry (they are dead weight, not evictions). */
    private purgeExpired(): void {
        const now = Date.now();
        for (const [key, item] of this.cache) {
            if (now > item.expiresAt) this.remove(key);
        }
    }

    private updateMetrics(): void {
        const total = this.metrics.hits + this.metrics.misses;
        this.metrics.hitRate = total > 0 ? this.metrics.hits / total : 0;
        this.metrics.size = this.cache.size;
        this.metrics.bytes = this.totalBytes;
    }
}
