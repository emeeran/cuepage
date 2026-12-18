/**
 * MemoryCacheService — TTL, least-recently-used eviction, and metrics.
 *
 * The plugin keeps transcripts (up to 150k chars, 7-day TTL) and video
 * metadata here, so what gets evicted under pressure matters: the entry
 * nobody has touched for longest, and expired entries before any live one.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { MemoryCacheService, estimateBytes } from '../../../src/services/cache/memory-cache';

afterEach(() => {
    jest.useRealTimers();
});

const keysPresent = (cache: MemoryCacheService, keys: string[]) => keys.filter(k => cache.get(k) !== null);

describe('MemoryCacheService — basics and TTL', () => {
    it('stores and returns values, and reports a miss as null', () => {
        const cache = new MemoryCacheService();
        cache.set('a', { n: 1 });

        expect(cache.get('a')).toEqual({ n: 1 });
        expect(cache.get('missing')).toBeNull();
    });

    it('expires an entry after its own TTL, else the default', () => {
        jest.useFakeTimers();
        const cache = new MemoryCacheService({ defaultTTL: 1000 });
        cache.set('short', 1, 100);
        cache.set('default', 2);

        jest.advanceTimersByTime(101);
        expect(cache.get('short')).toBeNull();
        expect(cache.get('default')).toBe(2);

        jest.advanceTimersByTime(900);
        expect(cache.get('default')).toBeNull();
    });

    it('deletes and clears', () => {
        const cache = new MemoryCacheService();
        cache.set('a', 1);
        cache.set('b', 2);

        expect(cache.delete('a')).toBe(true);
        expect(cache.delete('a')).toBe(false);
        cache.clear();
        expect(cache.get('b')).toBeNull();
        expect(cache.getMetrics().size).toBe(0);
    });
});

describe('MemoryCacheService — eviction', () => {
    it('evicts the least recently READ entry, not the oldest inserted one', () => {
        const cache = new MemoryCacheService({ maxSize: 3 });
        cache.set('a', 1);
        cache.set('b', 2);
        cache.set('c', 3);

        cache.get('a'); // a is now the most recently used
        cache.set('d', 4);

        expect(keysPresent(cache, ['a', 'b', 'c', 'd'])).toEqual(['a', 'c', 'd']);
    });

    it('treats rewriting a key as a use', () => {
        const cache = new MemoryCacheService({ maxSize: 2 });
        cache.set('a', 1);
        cache.set('b', 2);

        cache.set('a', 10); // refresh a
        cache.set('c', 3);

        expect(cache.get('b')).toBeNull();
        expect(cache.get('a')).toBe(10);
        expect(cache.get('c')).toBe(3);
    });

    it('rewriting a key at capacity never evicts anything', () => {
        const cache = new MemoryCacheService({ maxSize: 2 });
        cache.set('a', 1);
        cache.set('b', 2);

        cache.set('b', 20);

        expect(cache.get('a')).toBe(1);
        expect(cache.getMetrics().evictions).toBe(0);
    });

    it('drops expired entries before evicting a live one', () => {
        jest.useFakeTimers();
        const cache = new MemoryCacheService({ maxSize: 3, defaultTTL: 10_000 });
        cache.set('live-old', 1);
        cache.set('stale', 2, 50);
        cache.set('live-new', 3);

        jest.advanceTimersByTime(51);
        cache.set('incoming', 4);

        expect(keysPresent(cache, ['live-old', 'stale', 'live-new', 'incoming'])).toEqual([
            'live-old',
            'live-new',
            'incoming',
        ]);
        expect(cache.getMetrics().evictions).toBe(0); // purging the dead is not an eviction
    });

    it('can evict an entry whose key is the empty string', () => {
        const cache = new MemoryCacheService({ maxSize: 2 });
        cache.set('', 'empty-key');
        cache.set('b', 2);

        cache.set('c', 3);

        expect(cache.get('')).toBeNull();
        expect(cache.getMetrics().size).toBe(2);
    });

    it('never grows past maxSize under sustained writes', () => {
        const cache = new MemoryCacheService({ maxSize: 5 });
        for (let i = 0; i < 50; i++) cache.set(`k${i}`, i);

        expect(cache.getMetrics().size).toBe(5);
        expect(cache.getMetrics().evictions).toBe(45);
        expect(keysPresent(cache, ['k45', 'k46', 'k47', 'k48', 'k49'])).toHaveLength(5);
    });

    it('keeps a hot entry alive through a stream of one-off writes', () => {
        const cache = new MemoryCacheService({ maxSize: 3 });
        cache.set('hot', 'transcript');
        for (let i = 0; i < 20; i++) {
            cache.get('hot');
            cache.set(`once-${i}`, i);
        }

        expect(cache.get('hot')).toBe('transcript');
    });
});

describe('estimateBytes', () => {
    it('counts strings at two bytes per character and numbers at eight', () => {
        expect(estimateBytes('abcd')).toBe(8);
        expect(estimateBytes(42)).toBe(8);
        expect(estimateBytes(true)).toBe(4);
        expect(estimateBytes(null)).toBe(0);
        expect(estimateBytes(undefined)).toBe(0);
    });

    it('adds property names and a per-object overhead, recursively', () => {
        const flat = estimateBytes({ ab: 'xy' }); // 16 overhead + 4 key + 4 value
        expect(flat).toBe(24);
        expect(estimateBytes([{ ab: 'xy' }, { ab: 'xy' }])).toBe(16 + 2 * flat);
    });

    it('counts a shared object once and survives cycles', () => {
        const shared = { text: 'x'.repeat(100) };
        expect(estimateBytes([shared, shared])).toBe(16 + estimateBytes(shared));

        const cyclic: Record<string, unknown> = { name: 'loop' };
        cyclic.self = cyclic;
        expect(estimateBytes(cyclic)).toBeGreaterThan(0);
    });

    it('sizes a transcript by its text, segments included', () => {
        const text = 'x'.repeat(10_000);
        const transcript = { fullText: text, segments: [{ text, start: 0, duration: 1 }] };
        expect(estimateBytes(transcript)).toBeGreaterThan(40_000); // the text is held twice
    });
});

describe('MemoryCacheService — byte budget', () => {
    const KB = 1024;
    const blob = (kb: number) => 'x'.repeat((kb * KB) / 2); // estimateBytes = kb KiB

    it('evicts least recently used entries until a large value fits', () => {
        const cache = new MemoryCacheService({ maxBytes: 10 * KB });
        cache.set('a', blob(3));
        cache.set('b', blob(3));
        cache.set('c', blob(3));
        cache.get('a'); // a is the most recently used

        cache.set('big', blob(5));

        expect(keysPresent(cache, ['a', 'b', 'c', 'big'])).toEqual(['a', 'big']);
        expect(cache.getMetrics().evictions).toBe(2);
        expect(cache.getMetrics().bytes).toBeLessThanOrEqual(10 * KB);
    });

    it('never holds more than the budget under sustained writes', () => {
        const cache = new MemoryCacheService({ maxBytes: 20 * KB });
        for (let i = 0; i < 100; i++) {
            cache.set(`k${i}`, blob(1 + (i % 4)));
            expect(cache.getMetrics().bytes).toBeLessThanOrEqual(20 * KB);
        }
        expect(cache.get('k99')).not.toBeNull();
    });

    it('refuses a value larger than the whole budget, without evicting anything', () => {
        const cache = new MemoryCacheService({ maxBytes: 10 * KB });
        cache.set('small', blob(2));

        cache.set('huge', blob(11));

        expect(cache.get('huge')).toBeNull();
        expect(cache.get('small')).not.toBeNull();
        expect(cache.getMetrics().evictions).toBe(0);
    });

    it('an oversized rewrite drops the old value instead of serving it stale', () => {
        const cache = new MemoryCacheService({ maxBytes: 10 * KB });
        cache.set('k', 'old');

        cache.set('k', blob(11));

        expect(cache.get('k')).toBeNull();
    });

    it('drops expired entries before evicting live ones to make room', () => {
        jest.useFakeTimers();
        const cache = new MemoryCacheService({ maxBytes: 10 * KB, defaultTTL: 60_000 });
        cache.set('live', blob(4));
        cache.set('stale', blob(4), 10);
        jest.advanceTimersByTime(11);

        cache.set('incoming', blob(4));

        expect(cache.get('live')).not.toBeNull();
        expect(cache.get('incoming')).not.toBeNull();
        expect(cache.getMetrics().evictions).toBe(0);
    });

    it('keeps its byte count exact across rewrite, delete, expiry and clear', () => {
        jest.useFakeTimers();
        const cache = new MemoryCacheService({ maxBytes: 100 * KB });
        const bytesOf = (key: string, kb: number) => estimateBytes(key) + kb * KB;

        cache.set('a', blob(4));
        cache.set('b', blob(2), 10);
        expect(cache.getMetrics().bytes).toBe(bytesOf('a', 4) + bytesOf('b', 2));

        cache.set('a', blob(1)); // rewrite releases the old size
        expect(cache.getMetrics().bytes).toBe(bytesOf('a', 1) + bytesOf('b', 2));

        jest.advanceTimersByTime(11);
        cache.get('b'); // expired read releases it
        expect(cache.getMetrics().bytes).toBe(bytesOf('a', 1));

        cache.delete('a');
        expect(cache.getMetrics().bytes).toBe(0);

        cache.set('c', blob(3));
        cache.clear();
        expect(cache.getMetrics()).toMatchObject({ bytes: 0, size: 0 });
    });

    it('defaults to a 16 MiB budget: about twenty of the largest transcripts', () => {
        const cache = new MemoryCacheService();
        const huge = {
            fullText: 'x'.repeat(150_000),
            segments: [{ text: 'x'.repeat(150_000), start: 0, duration: 1 }],
        };
        for (let i = 0; i < 40; i++) cache.set(`t${i}`, { ...huge });

        const { size, bytes } = cache.getMetrics();
        expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
        expect(size).toBeGreaterThanOrEqual(20);
        expect(size).toBeLessThan(40);
    });
});

describe('MemoryCacheService — metrics', () => {
    it('counts hits, misses (expired included) and the hit rate', () => {
        jest.useFakeTimers();
        const cache = new MemoryCacheService();
        cache.set('a', 1, 10);

        cache.get('a'); // hit
        cache.get('nope'); // miss
        jest.advanceTimersByTime(11);
        cache.get('a'); // expired → miss, and removed

        const metrics = cache.getMetrics();
        expect(metrics).toMatchObject({ hits: 1, misses: 2, size: 0 });
        expect(metrics.hitRate).toBeCloseTo(1 / 3);
    });

    it('hands out a snapshot, not the live metrics object', () => {
        const cache = new MemoryCacheService();
        const snapshot = cache.getMetrics();
        cache.set('a', 1);

        expect(snapshot.size).toBe(0);
        expect(cache.getMetrics().size).toBe(1);
    });

    it('empties on destroy', () => {
        const cache = new MemoryCacheService();
        cache.set('a', 1);
        cache.destroy();

        expect(cache.get('a')).toBeNull();
    });
});
