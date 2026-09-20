/**
 * Simple in-memory cache with TTL support
 */

interface CacheItem<T> {
    data: T;
    expiresAt: number;
}

const MAX_SIZE = 100;
const DEFAULT_TTL = 300000; // 5 minutes

export class MemoryCacheService {
    private cache: Map<string, CacheItem<unknown>> = new Map();

    get<T>(key: string): T | null {
        const item = this.cache.get(key);

        if (!item) {
            return null;
        }

        if (Date.now() > item.expiresAt) {
            this.cache.delete(key);
            return null;
        }

        return item.data as T;
    }

    set<T>(key: string, data: T, ttl: number = DEFAULT_TTL): void {
        const expiresAt = Date.now() + ttl;

        // Evict oldest item if at capacity
        if (this.cache.size >= MAX_SIZE && !this.cache.has(key)) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey) {
                this.cache.delete(firstKey);
            }
        }

        this.cache.set(key, { data, expiresAt });
    }

    clear(): void {
        this.cache.clear();
    }
}
