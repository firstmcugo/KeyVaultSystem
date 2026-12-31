import type { NextFunction, Request, Response } from 'express';
import { cacheGuard } from './cacheGuard.js';

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

/**
 * Sliding-window rate limiter backed by CacheProvider (Redis ZSET Lua or Local sliding window).
 * Protects against malicious scraping, cache penetration floods, and brute-force attacks.
 */
export function createRateLimiter(options: {
  bucket: string;
  windowMs: number;
  maxRequests: number;
  message?: string;
}) {
  const { bucket, windowMs, maxRequests, message = '请求过于频繁，请稍后再试' } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const ip = getClientIp(req);
      const key = `rl:${bucket}:${ip}`;
      const result = await cacheGuard.getProvider().slidingWindowIncrement(key, windowMs, maxRequests);

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        cacheGuard.recordRateLimitBlock();
        res.setHeader('Retry-After', String(Math.ceil(result.resetMs / 1000)));
        res.status(429).json({
          error: 'RATE_LIMITED',
          message,
          retryAfterMs: result.resetMs,
        });
        return;
      }
      next();
    } catch {
      // Fail open on unexpected cache telemetry error so legitimate traffic isn't dropped
      next();
    }
  };
}
