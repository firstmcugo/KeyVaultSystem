import { env } from '../config/env.js';
import type { CacheDefenseMetrics } from '../../../shared/types.js';
import { BloomFilter } from './bloomFilter.js';
import { LocalCacheProvider, type CacheProvider } from './cacheProvider.js';

const NULL_SENTINEL = '__KV_NULL__';

interface LogicalEnvelope<T> {
  data: T;
  logicalExpireAt: number;
}

/**
 * Unified Multi-Layer Cache Defense Engine:
 *   1. Anti-Penetration: Bloom Filter gate + short-TTL Null-Object sentinel caching
 *   2. Anti-Breakdown:   In-process SingleFlight coalescing + Distributed Mutex Lock + Logical Expiration (SWR)
 *   3. Anti-Avalanche:   Randomized TTL jitter (0–20%) inside CacheProvider
 *   4. Observability:    Live counter telemetry surfaced in Admin Console
 */
export class CacheGuard {
  private provider: CacheProvider;
  private readonly bloom: BloomFilter;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly bgRefreshing = new Set<string>();

  private metrics = {
    cacheHits: 0,
    cacheMisses: 0,
    bloomRejectedPenetrations: 0,
    nullCacheBlockedPenetrations: 0,
    singleFlightCoalescedBreakdown: 0,
    logicalExpireBackgroundRefreshes: 0,
    rateLimitedRequests: 0,
    dbQueriesSaved: 0,
  };

  constructor(provider?: CacheProvider, expectedBloomItems = 50_000) {
    this.provider = provider ?? new LocalCacheProvider();
    this.bloom = new BloomFilter(expectedBloomItems, 0.005);
  }

  public setProvider(provider: CacheProvider): void {
    this.provider = provider;
  }

  public getProvider(): CacheProvider {
    return this.provider;
  }

  public registerValidKey(bloomKey: string): void {
    this.bloom.add(bloomKey);
  }

  public rebuildBloomFilter(validKeys: Iterable<string>): void {
    this.bloom.rebuild(validKeys);
  }

  public mightExistInBloom(bloomKey: string): boolean {
    return this.bloom.mightContain(bloomKey);
  }

  public recordRateLimitBlock(): void {
    this.metrics.rateLimitedRequests += 1;
    this.metrics.dbQueriesSaved += 1;
  }

  /**
   * Protected read with:
   * - Optional Bloom Filter gate (for point lookups like product ID / SKU / orderNo)
   * - Null-object cache for negative lookups
   * - SingleFlight coalescing + distributed mutex lock for cache breakdown protection
   */
  public async getOrLoad<T>(options: {
    cacheKey: string;
    bloomKey?: string;
    ttlSeconds?: number;
    nullTtlSeconds?: number;
    loader: () => Promise<T | null>;
  }): Promise<T | null> {
    const {
      cacheKey,
      bloomKey,
      ttlSeconds = env.CACHE_BASE_TTL_SECONDS,
      nullTtlSeconds = env.CACHE_NULL_TTL_SECONDS,
      loader,
    } = options;

    // Defense Layer 1: Bloom Filter (blocks non-existent keys with O(k) & 0 DB calls)
    if (bloomKey && !this.bloom.mightContain(bloomKey)) {
      this.metrics.bloomRejectedPenetrations += 1;
      this.metrics.dbQueriesSaved += 1;
      return null;
    }

    // Fast path: check cache
    const cached = await this.provider.get(cacheKey);
    if (cached !== null) {
      if (cached === NULL_SENTINEL) {
        // Defense Layer 2: Null-value sentinel stopped a false-positive / deleted-key probe
        this.metrics.nullCacheBlockedPenetrations += 1;
        this.metrics.dbQueriesSaved += 1;
        return null;
      }
      this.metrics.cacheHits += 1;
      this.metrics.dbQueriesSaved += 1;
      return JSON.parse(cached) as T;
    }

    this.metrics.cacheMisses += 1;

    // Defense Layer 3: SingleFlight in-process request coalescing (stops local thundering herd)
    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      this.metrics.singleFlightCoalescedBreakdown += 1;
      this.metrics.dbQueriesSaved += 1;
      return existingFlight as Promise<T | null>;
    }

    const loadPromise = this.loadWithDistributedLock<T>(
      cacheKey,
      ttlSeconds,
      nullTtlSeconds,
      loader
    ).finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, loadPromise);
    return loadPromise;
  }

  private async loadWithDistributedLock<T>(
    cacheKey: string,
    ttlSeconds: number,
    nullTtlSeconds: number,
    loader: () => Promise<T | null>
  ): Promise<T | null> {
    const lockKey = `lock:${cacheKey}`;

    for (let attempt = 0; attempt < 4; attempt++) {
      // Double-check cache before taking lock
      const recheck = await this.provider.get(cacheKey);
      if (recheck !== null) {
        if (recheck === NULL_SENTINEL) {
          this.metrics.nullCacheBlockedPenetrations += 1;
          this.metrics.dbQueriesSaved += 1;
          return null;
        }
        this.metrics.cacheHits += 1;
        this.metrics.dbQueriesSaved += 1;
        return JSON.parse(recheck) as T;
      }

      const lockToken = await this.provider.acquireLock(lockKey, 3000);
      if (lockToken) {
        try {
          const fresh = await loader();
          if (fresh === null || fresh === undefined) {
            await this.provider.set(cacheKey, NULL_SENTINEL, nullTtlSeconds);
            return null;
          }
          await this.provider.set(cacheKey, JSON.stringify(fresh), ttlSeconds);
          return fresh;
        } finally {
          await this.provider.releaseLock(lockKey, lockToken);
        }
      }

      // Another instance holds the rebuild lock — back off briefly with jitter
      this.metrics.singleFlightCoalescedBreakdown += 1;
      await new Promise((resolve) => setTimeout(resolve, 40 + Math.floor(Math.random() * 40)));
    }

    // Fallback direct read if lock timed out after retries
    const fresh = await loader();
    if (fresh !== null && fresh !== undefined) {
      await this.provider.set(cacheKey, JSON.stringify(fresh), ttlSeconds);
    }
    return fresh;
  }

  /**
   * Logical-Expiration (Stale-While-Revalidate) reader for ultra-hot catalog keys:
   * Never causes a synchronized stall on hot storefront listings — serves cached value
   * immediately while a single lock holder refreshes asynchronously in the background.
   */
  public async getWithLogicalExpire<T>(options: {
    cacheKey: string;
    logicalTtlSeconds: number;
    physicalTtlSeconds?: number;
    loader: () => Promise<T>;
  }): Promise<T> {
    const {
      cacheKey,
      logicalTtlSeconds,
      physicalTtlSeconds = Math.max(logicalTtlSeconds * 5, 600),
      loader,
    } = options;

    const raw = await this.provider.get(cacheKey);
    if (raw) {
      const envObj = JSON.parse(raw) as LogicalEnvelope<T>;
      this.metrics.cacheHits += 1;
      this.metrics.dbQueriesSaved += 1;

      if (Date.now() > envObj.logicalExpireAt && !this.bgRefreshing.has(cacheKey)) {
        this.bgRefreshing.add(cacheKey);
        this.metrics.logicalExpireBackgroundRefreshes += 1;
        void this.refreshLogicalInBackground(cacheKey, logicalTtlSeconds, physicalTtlSeconds, loader);
      }
      return envObj.data;
    }

    this.metrics.cacheMisses += 1;

    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      this.metrics.singleFlightCoalescedBreakdown += 1;
      this.metrics.dbQueriesSaved += 1;
      return existingFlight as Promise<T>;
    }

    const promise = (async () => {
      const lockKey = `lock:swr:${cacheKey}`;
      const token = await this.provider.acquireLock(lockKey, 3000);
      try {
        const fresh = await loader();
        const envelope: LogicalEnvelope<T> = {
          data: fresh,
          logicalExpireAt: Date.now() + logicalTtlSeconds * 1000,
        };
        await this.provider.set(cacheKey, JSON.stringify(envelope), physicalTtlSeconds);
        return fresh;
      } finally {
        if (token) await this.provider.releaseLock(lockKey, token);
      }
    })().finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, promise);
    return promise;
  }

  private async refreshLogicalInBackground<T>(
    cacheKey: string,
    logicalTtlSeconds: number,
    physicalTtlSeconds: number,
    loader: () => Promise<T>
  ): Promise<void> {
    const lockKey = `lock:swr:${cacheKey}`;
    const token = await this.provider.acquireLock(lockKey, 3000);
    if (!token) {
      this.bgRefreshing.delete(cacheKey);
      return;
    }
    try {
      const fresh = await loader();
      const envelope: LogicalEnvelope<T> = {
        data: fresh,
        logicalExpireAt: Date.now() + logicalTtlSeconds * 1000,
      };
      await this.provider.set(cacheKey, JSON.stringify(envelope), physicalTtlSeconds);
    } catch (err) {
      console.error('[CacheGuard] Background logical-expire refresh failed:', err);
    } finally {
      await this.provider.releaseLock(lockKey, token);
      this.bgRefreshing.delete(cacheKey);
    }
  }

  public async invalidate(...cacheKeys: string[]): Promise<void> {
    await this.provider.del(...cacheKeys);
  }

  public getMetrics(): CacheDefenseMetrics {
    const bf = this.bloom.getStats();
    return {
      mode: this.provider.mode,
      bloomFilterSizeBits: bf.sizeBits,
      bloomFilterItems: bf.itemCount,
      ...this.metrics,
    };
  }
}

export const cacheGuard = new CacheGuard();
