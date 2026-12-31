import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';

export interface CacheProvider {
  readonly mode: 'redis' | 'local';
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  acquireLock(lockKey: string, ttlMs: number): Promise<string | null>;
  releaseLock(lockKey: string, token: string): Promise<void>;
  slidingWindowIncrement(key: string, windowMs: number, limit: number): Promise<{ allowed: boolean; remaining: number; resetMs: number }>;
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: (message: string) => void): Promise<void>;
  close(): Promise<void>;
}

/**
 * Add 0–20% randomized TTL jitter to prevent synchronized Cache Avalanche.
 */
export function withJitter(ttlSeconds: number): number {
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(ttlSeconds * 0.2)));
  return ttlSeconds + jitter;
}

/**
 * Local in-process LRU + Distributed-Lock-Compatible Cache Provider.
 * Used automatically when REDIS_URL is not configured or Redis is unreachable,
 * preserving the exact same anti-penetration, anti-breakdown, and rate-limit semantics.
 */
export class LocalCacheProvider implements CacheProvider {
  public readonly mode = 'local' as const;
  private readonly store = new Map<string, { value: string; expiresAt: number }>();
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();
  private readonly windows = new Map<string, number[]>();
  private readonly listeners = new Map<string, Set<(msg: string) => void>>();
  private readonly maxEntries: number;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries;
    this.cleanupTimer = setInterval(() => this.sweepExpired(), 30_000);
    this.cleanupTimer.unref();
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [k, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) this.store.delete(k);
    }
    for (const [k, lock] of this.locks.entries()) {
      if (lock.expiresAt <= now) this.locks.delete(k);
    }
  }

  public async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    // LRU touch
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  public async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    const finalTtl = withJitter(ttlSeconds);
    this.store.set(key, { value, expiresAt: Date.now() + finalTtl * 1000 });
  }

  public async del(...keys: string[]): Promise<void> {
    for (const k of keys) {
      this.store.delete(k);
    }
  }

  public async acquireLock(lockKey: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const existing = this.locks.get(lockKey);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = crypto.randomUUID();
    this.locks.set(lockKey, { token, expiresAt: now + ttlMs });
    return token;
  }

  public async releaseLock(lockKey: string, token: string): Promise<void> {
    const existing = this.locks.get(lockKey);
    if (existing && existing.token === token) {
      this.locks.delete(lockKey);
    }
  }

  public async slidingWindowIncrement(
    key: string,
    windowMs: number,
    limit: number
  ): Promise<{ allowed: boolean; remaining: number; resetMs: number }> {
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (this.windows.get(key) ?? []).filter((ts) => ts > cutoff);
    if (timestamps.length >= limit) {
      const oldest = timestamps[0] ?? now;
      this.windows.set(key, timestamps);
      return {
        allowed: false,
        remaining: 0,
        resetMs: Math.max(100, oldest + windowMs - now),
      };
    }
    timestamps.push(now);
    this.windows.set(key, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, limit - timestamps.length),
      resetMs: windowMs,
    };
  }

  public async publish(channel: string, message: string): Promise<void> {
    const subs = this.listeners.get(channel);
    if (!subs) return;
    for (const fn of subs) {
      fn(message);
    }
  }

  public async subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    let subs = this.listeners.get(channel);
    if (!subs) {
      subs = new Set();
      this.listeners.set(channel, subs);
    }
    subs.add(handler);
  }

  public async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.store.clear();
    this.locks.clear();
    this.windows.clear();
  }
}

const LUA_RELEASE_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const LUA_SLIDING_WINDOW = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("ZREMRANGEBYSCORE", key, 0, now - window)
local count = redis.call("ZCARD", key)
if count >= limit then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  local resetMs = window
  if oldest[2] then
    resetMs = math.max(100, tonumber(oldest[2]) + window - now)
  end
  return {0, 0, resetMs}
end
redis.call("ZADD", key, now, member)
redis.call("PEXPIRE", key, window)
return {1, limit - count - 1, window}
`;

/**
 * Production Redis Cache Provider using atomic Lua scripts for safe lock release
 * and distributed sliding-window rate limiting, plus Pub/Sub for multi-instance SSE sync.
 */
export class RedisCacheProvider implements CacheProvider {
  public readonly mode = 'redis' as const;
  private readonly client: Redis;
  private readonly subClient: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: true,
    });
    this.subClient = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: true,
    });
  }

  public async connect(): Promise<void> {
    await Promise.all([this.client.connect(), this.subClient.connect()]);
  }

  public async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  public async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(key, value, 'EX', withJitter(ttlSeconds));
  }

  public async del(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.client.del(...keys);
  }

  public async acquireLock(lockKey: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomUUID();
    const ok = await this.client.set(lockKey, token, 'PX', ttlMs, 'NX');
    return ok === 'OK' ? token : null;
  }

  public async releaseLock(lockKey: string, token: string): Promise<void> {
    await this.client.eval(LUA_RELEASE_LOCK, 1, lockKey, token);
  }

  public async slidingWindowIncrement(
    key: string,
    windowMs: number,
    limit: number
  ): Promise<{ allowed: boolean; remaining: number; resetMs: number }> {
    const now = Date.now();
    const member = `${now}:${crypto.randomUUID()}`;
    const res = (await this.client.eval(
      LUA_SLIDING_WINDOW,
      1,
      key,
      String(now),
      String(windowMs),
      String(limit),
      member
    )) as [number, number, number];
    return {
      allowed: res[0] === 1,
      remaining: Number(res[1]),
      resetMs: Number(res[2]),
    };
  }

  public async publish(channel: string, message: string): Promise<void> {
    await this.client.publish(channel, message);
  }

  public async subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    await this.subClient.subscribe(channel);
    this.subClient.on('message', (ch, msg) => {
      if (ch === channel) handler(msg);
    });
  }

  public async close(): Promise<void> {
    await Promise.allSettled([this.client.quit(), this.subClient.quit()]);
  }
}

export async function createCacheProvider(): Promise<CacheProvider> {
  if (env.REDIS_URL && env.REDIS_URL.trim().length > 0) {
    try {
      const redis = new RedisCacheProvider(env.REDIS_URL.trim());
      await redis.connect();
      console.log('[Cache] Connected to Redis:', env.REDIS_URL);
      return redis;
    } catch (err) {
      console.warn(
        '[Cache] Failed to connect to Redis; falling back to isomorphic LocalCacheProvider:',
        err instanceof Error ? err.message : err
      );
    }
  }
  console.log('[Cache] Running in isomorphic LocalCacheProvider mode (Bloom + SingleFlight + Jittered LRU)');
  return new LocalCacheProvider();
}
