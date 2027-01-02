import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import {
  attachOptionalUser,
  requireAuth,
  type AuthenticatedRequest,
} from '../security/auth.js';
import { createRateLimiter, getClientIp } from '../cache/rateLimiter.js';
import {
  OrderError,
  createOrder,
  listMyOrders,
  lookupOrdersByIdentifier,
} from '../services/orderService.js';
import {
  AlipayServiceError,
  closeAlipayTradeAndCancelOrder,
} from '../services/alipayService.js';
import {
  AlipayConfigError,
  createAlipaySdk,
  loadAlipayRuntimeConfig,
} from '../services/alipayConfig.js';
import { MarketingError, previewOrderPricing } from '../services/marketingService.js';

export const orderRoutes = Router();

const createOrderLimiter = createRateLimiter({
  bucket: 'orders:create',
  windowMs: 60_000,
  maxRequests: 25,
  message: '下单频率过高，请稍后再试',
});

const lookupLimiter = createRateLimiter({
  bucket: 'orders:lookup',
  windowMs: 60_000,
  maxRequests: 40,
  message: '查单过于频繁，请稍后再试',
});

const createOrderSchema = z.object({
  productId: z.coerce.number().int().positive('请选择有效的商品'),
  quantity: z.coerce.number().int().min(1, '购买数量至少为 1').max(500),
  contactEmail: z.string().trim().email('请输入有效接收邮箱').max(160),
  querySecret: z
    .string()
    .trim()
    .max(32, '查单提取密码最多 32 位')
    .refine((v) => v.length === 0 || v.length >= 4, '提取密码如填写须至少 4 位')
    .optional(),
  couponCode: z.string().trim().max(40).optional(),
  paymentChannel: z
    .literal('alipay', {
      errorMap: () => ({ message: '当前交易仅限使用支付宝支付' }),
    })
    .default('alipay'),
});

const pricingPreviewSchema = z.object({
  productId: z.coerce.number().int().positive('请选择有效的商品'),
  quantity: z.coerce.number().int().min(1, '购买数量至少为 1').max(500),
  couponCode: z.string().trim().max(40).optional(),
});

const lookupSchema = z
  .object({
    identifier: z.string().trim().min(5, '请输入订单号或接收邮箱').max(160).optional(),
    orderNo: z.string().trim().min(5).max(160).optional(),
    querySecret: z.string().trim().max(32).optional(),
  })
  .superRefine((val, ctx) => {
    const raw = (val.identifier ?? val.orderNo ?? '').trim();
    if (!raw) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '请输入订单号或接收邮箱' });
      return;
    }
    if (raw.includes('@')) {
      const emailCheck = z.string().email().safeParse(raw);
      if (!emailCheck.success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '请输入有效的接收邮箱格式' });
      }
    } else if (!/^[A-Za-z0-9-]{6,40}$/.test(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '订单号格式无效，或请填写完整接收邮箱' });
    }
  });

orderRoutes.post('/pricing-preview', lookupLimiter, async (req, res, next) => {
  try {
    const parsed = pricingPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '计价参数无效',
      });
      return;
    }
    const pricing = await previewOrderPricing(parsed.data);
    res.json({ pricing });
  } catch (err) {
    if (err instanceof MarketingError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

orderRoutes.post('/', createOrderLimiter, attachOptionalUser, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '下单参数无效',
      });
      return;
    }

    // Pre-validate Alipay runtime config & RSA keys BEFORE locking any card-key stock
    try {
      const alipayCfg = loadAlipayRuntimeConfig();
      createAlipaySdk(alipayCfg);
    } catch (cfgErr) {
      if (cfgErr instanceof AlipayConfigError) {
        res.status(503).json({
          error: cfgErr.code,
          message: `未扣减库存：${cfgErr.message}`,
        });
        return;
      }
      res.status(503).json({
        error: 'ALIPAY_INIT_FAILED',
        message: `未扣减库存：支付宝初始化失败（${cfgErr instanceof Error ? cfgErr.message : '配置异常'}）`,
      });
      return;
    }

    const headerIdem = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof headerIdem === 'string' && headerIdem.trim().length >= 8
        ? headerIdem.trim().slice(0, 80)
        : `auto-${crypto.randomUUID()}`;

    const result = await createOrder({
      ...parsed.data,
      idempotencyKey,
      user: req.user,
      clientIp: getClientIp(req),
    });

    res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    if (err instanceof OrderError) {
      res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        ...(err.meta ? { meta: err.meta } : {}),
      });
      return;
    }
    next(err);
  }
});

// Close unpaid trade on Alipay (`alipay.trade.close`) and release locked card-key stock
orderRoutes.post('/:orderNo/cancel', attachOptionalUser, async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo)
      ? req.params.orderNo[0]
      : req.params.orderNo;
    if (!orderNo || !/^[A-Za-z0-9-]{6,40}$/.test(orderNo)) {
      res.status(400).json({ error: 'INVALID_ORDER_NO', message: '订单号格式无效' });
      return;
    }
    const querySecret = typeof req.body?.querySecret === 'string' ? req.body.querySecret : undefined;
    const result = await closeAlipayTradeAndCancelOrder({
      orderNo,
      querySecret,
      user: req.user,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

orderRoutes.post('/lookup', lookupLimiter, attachOptionalUser, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = lookupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '请输入有效订单号',
      });
      return;
    }

    const identifier = (parsed.data.identifier ?? parsed.data.orderNo ?? '').trim();
    const orders = await lookupOrdersByIdentifier({
      identifier,
      querySecret: parsed.data.querySecret,
      user: req.user,
    });
    res.json({ order: orders[0], orders });
  } catch (err) {
    if (err instanceof OrderError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

orderRoutes.get('/my', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const orders = await listMyOrders(req.user!.id);
    res.json({ orders, serverTime: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
});
