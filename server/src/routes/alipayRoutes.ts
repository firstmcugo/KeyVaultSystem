import express, { Router } from 'express';
import { z } from 'zod';
import { attachOptionalUser, type AuthenticatedRequest } from '../security/auth.js';
import { createRateLimiter, getClientIp } from '../cache/rateLimiter.js';
import { AlipayConfigError, getPublicAlipayStatus } from '../services/alipayConfig.js';
import {
  AlipayServiceError,
  createAlipayPagePay,
  handleAlipayAsyncNotify,
  queryAlipayAndSyncOrder,
  verifyAlipayReturnAndSync,
} from '../services/alipayService.js';
import { OrderError } from '../services/orderService.js';

export const alipayRoutes = Router();

const alipayActionLimiter = createRateLimiter({
  bucket: 'alipay:actions',
  windowMs: 60_000,
  maxRequests: 40,
  message: '支付宝接口请求过于频繁，请稍后重试',
});

const orderActionSchema = z.object({
  orderNo: z
    .string()
    .trim()
    .min(6)
    .max(40)
    .regex(/^[A-Za-z0-9-]+$/, '订单号格式无效'),
  querySecret: z.string().trim().max(32).optional(),
});

const payLaunchSchema = orderActionSchema.extend({
  clientType: z.enum(['auto', 'pc', 'mobile']).optional(),
});

// Safe non-sensitive status check (never exposes keys/secrets)
alipayRoutes.get('/status', (_req, res) => {
  res.json(getPublicAlipayStatus());
});

// 1. Auto-routed Alipay pay launcher:
//    - Desktop -> alipay.trade.page.pay (POST HTML form)
//    - Mobile  -> alipay.trade.wap.pay  (GET URL + POST HTML form to trigger Alipay App)
const handleCreatePay: express.RequestHandler = async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = payLaunchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '订单号参数无效',
      });
      return;
    }

    const result = await createAlipayPagePay({
      orderNo: parsed.data.orderNo,
      querySecret: parsed.data.querySecret,
      user: req.user,
      clientType: parsed.data.clientType,
      userAgent: req.get('user-agent'),
      requestOrigin: req.header('origin'),
      requestProtocol: req.protocol,
      requestHost: req.get('host'),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
};

alipayRoutes.post('/page-pay', alipayActionLimiter, attachOptionalUser, handleCreatePay);
alipayRoutes.post('/pay', alipayActionLimiter, attachOptionalUser, handleCreatePay);

// 2. alipay.trade.query -> active trade confirmation & automatic card-key delivery
alipayRoutes.post(
  '/query',
  alipayActionLimiter,
  attachOptionalUser,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = orderActionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '订单号参数无效',
        });
        return;
      }

      const result = await queryAlipayAndSyncOrder({
        orderNo: parsed.data.orderNo,
        querySecret: parsed.data.querySecret,
        user: req.user,
        ipAddress: getClientIp(req),
      });
      res.json(result);
    } catch (err) {
      if (err instanceof OrderError) {
        res.status(err.statusCode).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof AlipayConfigError) {
        res.status(503).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof AlipayServiceError) {
        res.status(err.statusCode).json({ error: err.code, message: err.message });
        return;
      }
      next(err);
    }
  }
);

// 3. Synchronous return verification (verifies RSA2 signature first, then actively queries Alipay)
alipayRoutes.post('/return/verify', alipayActionLimiter, async (req, res, next) => {
  try {
    const params = req.body?.params;
    if (!params || typeof params !== 'object') {
      res.status(400).json({ error: 'INVALID_RETURN_PARAMS', message: '缺少同步回跳参数' });
      return;
    }

    const result = await verifyAlipayReturnAndSync(
      params as Record<string, unknown>,
      getClientIp(req)
    );
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

// 4. Alipay Async Notify endpoint (application/x-www-form-urlencoded ONLY, returns plain text success/fail)
alipayRoutes.post(
  '/notify',
  express.urlencoded({ extended: false, limit: '256kb' }),
  async (req, res) => {
    const outcome = await handleAlipayAsyncNotify(
      (req.body ?? {}) as Record<string, unknown>,
      getClientIp(req)
    );
    res.type('text/plain').send(outcome);
  }
);
