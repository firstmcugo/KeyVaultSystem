import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import multer from 'multer';
import { env } from './config/env.js';
import { publicRoutes } from './routes/publicRoutes.js';
import { authRoutes } from './routes/authRoutes.js';
import { orderRoutes } from './routes/orderRoutes.js';
import { adminRoutes } from './routes/adminRoutes.js';
import { alipayRoutes } from './routes/alipayRoutes.js';

class CorsForbiddenError extends Error {
  constructor(message = 'CORS origin not allowed') {
    super(message);
    this.name = 'CorsForbiddenError';
  }
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseConfiguredOrigins(rawOrigins: string): Set<string> {
  const allowed = new Set<string>();
  for (const part of rawOrigins.split(',')) {
    const normalized = normalizeOrigin(part);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

export function isAllowedCorsOrigin(input: {
  origin: string | undefined;
  configuredOrigins: string;
  nodeEnv: string;
  requestProtocol?: string;
  requestHost?: string;
}): boolean {
  if (!input.origin) {
    return true;
  }

  const normalizedOrigin = normalizeOrigin(input.origin);
  if (!normalizedOrigin) {
    return false;
  }

  // 1. Explicitly configured CLIENT_ORIGIN (supports comma-separated list & strips trailing slashes)
  const allowedSet = parseConfiguredOrigins(input.configuredOrigins);
  if (allowedSet.has(normalizedOrigin)) {
    return true;
  }

  // 2. Same-origin requests served behind Nginx / reverse proxy
  if (input.requestHost) {
    const cleanHost = input.requestHost.trim().toLowerCase();
    const proto = (input.requestProtocol || 'http').replace(/:$/, '').toLowerCase();
    const sameProtoOrigin = normalizeOrigin(`${proto}://${cleanHost}`);
    if (sameProtoOrigin && normalizedOrigin === sameProtoOrigin) {
      return true;
    }
    // Permit HTTPS frontend -> HTTP backend when reverse proxy terminates TLS without X-Forwarded-Proto
    if (proto === 'http') {
      const httpsSameHostOrigin = normalizeOrigin(`https://${cleanHost}`);
      if (httpsSameHostOrigin && normalizedOrigin === httpsSameHostOrigin) {
        return true;
      }
    }
  }

  // 3. Local development loopback origins
  if (
    input.nodeEnv !== 'production' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin)
  ) {
    return true;
  }

  return false;
}

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  app.use(
    cors((req, callback) => {
      const origin = req.header('origin');
      const allowed = isAllowedCorsOrigin({
        origin,
        configuredOrigins: env.CLIENT_ORIGIN,
        nodeEnv: env.NODE_ENV,
        requestProtocol: req.protocol,
        requestHost: req.get('host'),
      });

      if (allowed) {
        callback(null, { origin: true, credentials: true });
        return;
      }
      callback(new CorsForbiddenError());
    })
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.use('/api', publicRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/alipay', alipayRoutes);
  app.use('/api/admin', adminRoutes);

  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: '接口路径不存在' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CorsForbiddenError) {
      res.status(403).json({
        error: 'CORS_ORIGIN_NOT_ALLOWED',
        message: err.message,
      });
      return;
    }

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'FILE_TOO_LARGE', message: '上传文件大小不能超过 5 MB' });
        return;
      }
      res.status(400).json({ error: 'UPLOAD_ERROR', message: err.message });
      return;
    }

    console.error('[Server Error]', err);
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message:
        env.NODE_ENV === 'production'
          ? '服务暂时不可用，请稍后重试'
          : err instanceof Error
            ? err.message
            : 'Unknown server error',
    });
  });

  return app;
}
