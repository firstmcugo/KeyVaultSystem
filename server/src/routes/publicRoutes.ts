import { Router } from 'express';
import { createRateLimiter } from '../cache/rateLimiter.js';
import {
  getActiveCatalog,
  getInitialStockSnapshot,
  getProductByIdOrSku,
} from '../services/catalogService.js';
import { sseHub } from '../realtime/sseHub.js';
import { checkDbHealth } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';

export const publicRoutes = Router();

const catalogLimiter = createRateLimiter({
  bucket: 'public:catalog',
  windowMs: 60_000,
  maxRequests: 180,
  message: '浏览请求频率过高，请稍后重试',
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

publicRoutes.get('/stream/stock', async (req, res, next) => {
  try {
    const snapshot = await getInitialStockSnapshot();
    const cleanup = sseHub.addClient(res, snapshot);
    req.on('close', cleanup);
  } catch (err) {
    next(err);
  }
});
