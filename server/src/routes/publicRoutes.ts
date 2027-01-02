import { Router } from 'express';
import { z } from 'zod';
import { createRateLimiter, getClientIp } from '../cache/rateLimiter.js';
import {
  getActiveCatalog,
  getInitialStockSnapshot,
  getProductByIdOrSku,
} from '../services/catalogService.js';
import { sseHub } from '../realtime/sseHub.js';
import { checkDbHealth } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { getSiteConfig } from '../services/siteSettingsService.js';
import { MarketingError, subscribeProductRestock } from '../services/marketingService.js';
import { AuthError } from '../services/authService.js';

export const publicRoutes = Router();

const catalogLimiter = createRateLimiter({
  bucket: 'public:catalog',
  windowMs: 60_000,
  maxRequests: 180,
  message: '浏览请求频率过高，请稍后重试',
});

const restockSubLimiter = createRateLimiter({
  bucket: 'public:restock_sub',
  windowMs: 10 * 60_000,
  maxRequests: 12,
  message: '到货提醒登记过于频繁，请稍后再试',
});

const restockSubSchema = z.object({
  email: z.string().trim().email('请输入有效的接收邮箱地址').max(160),
});

publicRoutes.get('/health', async (_req, res) => {
  const db = await checkDbHealth();
  res.status(db.ok ? 200 : 503).json({
    status: db.ok ? 'ok' : 'degraded',
    database: db,
    cache: cacheGuard.getMetrics(),
    sseClients: sseHub.getClientCount(),
    timestamp: new Date().toISOString(),
  });
});

publicRoutes.get('/products', catalogLimiter, async (_req, res, next) => {
  try {
    const products = await getActiveCatalog();
    const totalAvailableKeys = products.reduce((sum, p) => sum + p.stockCount, 0);
    res.json({
      products,
      summary: {
        totalAvailableKeys,
        activeSkuCount: products.length,
        inStockSkuCount: products.filter((p) => p.stockCount > 0).length,
      },
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

publicRoutes.get('/products/:idOrSku', catalogLimiter, async (req, res, next) => {
  try {
    const rawParam = req.params.idOrSku;
    const idOrSku = Array.isArray(rawParam) ? rawParam[0] : rawParam;
    if (!idOrSku || idOrSku.length > 64 || !/^[A-Za-z0-9_-]+$/.test(idOrSku)) {
      res.status(400).json({ error: 'INVALID_SKU_PARAM', message: '非法的商品编号参数' });
      return;
    }

    const product = await getProductByIdOrSku(idOrSku);
    if (!product) {
      res.status(404).json({ error: 'PRODUCT_NOT_FOUND', message: '商品不存在或已下架' });
      return;
    }
    res.json({ product });
  } catch (err) {
    next(err);
  }
});

publicRoutes.get('/site-config', catalogLimiter, async (_req, res, next) => {
  try {
    const config = await getSiteConfig();
    res.json({ config });
  } catch (err) {
    next(err);
  }
});

publicRoutes.post('/products/:id/restock-notify', restockSubLimiter, async (req, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const productId = Number(rawId);
    if (!Number.isInteger(productId) || productId <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '商品 ID 无效' });
      return;
    }
    const parsed = restockSubSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '请输入有效的邮箱地址',
      });
      return;
    }
    const result = await subscribeProductRestock({
      productId,
      email: parsed.data.email,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof MarketingError || err instanceof AuthError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

publicRoutes.get('/stream/stock', async (req, res, next) => {
  try {
    const snapshot = await getInitialStockSnapshot();
    const cleanup = sseHub.addClient(res, snapshot);
    req.on('close', cleanup);
  } catch (err) {
    next(err);
  }
});
