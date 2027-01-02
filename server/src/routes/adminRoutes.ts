import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { requireAdmin, type AuthenticatedRequest } from '../security/auth.js';
import { getClientIp } from '../cache/rateLimiter.js';
import {
  AdminError,
  batchConfigureProducts,
  buildExcelTemplateBuffer,
  createProduct,
  deleteProducts,
  exportAdminOrdersExcel,
  getAdminOverview,
  importExcelCardKeys,
  listAdminCardKeys,
  listAdminOrders,
  listAdminProducts,
  listAdminUsers,
  listAuditLogs,
  listImportBatches,
  reissueOrderKeys,
  revealCardKeyPlaintext,
  updateProduct,
  voidAvailableCardKeys,
} from '../services/adminService.js';
import { getSiteConfig, SiteConfigError, updateSiteConfig } from '../services/siteSettingsService.js';
import {
  createAdminCoupon,
  deleteAdminCoupon,
  listAdminCoupons,
  listAdminRestockSubscriptions,
  MarketingError,
  toggleAdminCouponStatus,
} from '../services/marketingService.js';
import { getProductByIdOrSku, warmUpBloomFilter } from '../services/catalogService.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { AlipayConfigError } from '../services/alipayConfig.js';
import {
  AlipayServiceError,
  closeAlipayTradeAndCancelOrder,
  queryAlipayAndSyncOrder,
  queryAlipayRefundStatus,
  refundAlipayOrder,
} from '../services/alipayService.js';
import { OrderError, fetchOrderRefunds } from '../services/orderService.js';
import {
  EmailServiceError,
  getAdminRestockAlertSettings,
  getEmailRuntimeStatus,
  listRecentAdminOrderNotifications,
  listRecentStockoutNotifications,
  resendOrderEmailByOrderNo,
  sendAdminRestockTestEmail,
  sendAdminTestEmail,
  updateAdminRestockAlertSettings,
} from '../services/emailService.js';
import { pool } from '../db/pool.js';
import type { RowDataPacket } from 'mysql2/promise';

export const adminRoutes = Router();

// Every admin route requires authenticated admin JWT cookie
adminRoutes.use(requireAdmin);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max
    files: 1,
  },
});

const tierPricingRuleSchema = z.object({
  minQty: z.coerce.number().int().min(2).max(500),
  discountPercent: z.coerce.number().int().min(10).max(99),
});

const productCreateSchema = z.object({
  skuCode: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, '商品编码仅支持字母、数字、下划线和短横线'),
  name: z.string().trim().min(2).max(160),
  category: z.string().trim().min(1).max(64).default('通用凭证'),
  description: z.string().trim().max(500).default(''),
  deliveryNote: z.string().trim().max(300).default('付款成功后系统实时自动发放卡密。'),
  priceCents: z.coerce.number().int().min(1).max(10_000_000),
  maxPerOrder: z.coerce.number().int().min(1).max(500).default(10),
  status: z.enum(['active', 'inactive']).default('active'),
  productType: z.enum(['card_key', 'account']).default('card_key'),
  tierPricing: z.array(tierPricingRuleSchema).max(6).optional(),
  initialStockCount: z.coerce.number().int().min(0).max(5000).default(0),
  initialKeys: z.array(z.string().trim().max(256)).max(5000).optional(),
});

export const productUpdateSchema = z
  .object({
    skuCode: z
      .string()
      .trim()
      .min(2, 'SKU 编码至少 2 个字符')
      .max(64, 'SKU 编码最多 64 个字符')
      .regex(/^[A-Za-z0-9_-]+$/, '商品编码仅支持字母、数字、下划线和短横线')
      .optional(),
    name: z
      .string()
      .trim()
      .min(2, '商品名称至少 2 个字符')
      .max(160, '商品名称最多 160 个字符')
      .optional(),
    category: z
      .string()
      .trim()
      .min(1, '商品分类不能为空')
      .max(64, '商品分类最多 64 个字符')
      .optional(),
    description: z.string().trim().max(500, '商品简介最多 500 个字符').optional(),
    deliveryNote: z.string().trim().max(300, '发货提示文案最多 300 个字符').optional(),
    priceCents: z.coerce
      .number()
      .int('单价须为整数分')
      .min(1, '单价至少为 0.01 元')
      .max(10_000_000, '单价超出上限')
      .optional(),
    maxPerOrder: z.coerce
      .number()
      .int('单笔限购须为整数')
      .min(1, '单笔限购至少为 1')
      .max(500, '单笔限购最多 500')
      .optional(),
    status: z.enum(['active', 'inactive']).optional(),
    productType: z.enum(['card_key', 'account']).optional(),
    tierPricing: z.array(tierPricingRuleSchema).max(6).optional(),
    appendKeys: z
      .array(z.string().trim().max(256, '单条记录长度不能超过 256 个字符'))
      .max(5000, '单次编辑最多直接追加 5000 条记录，更多请使用 Excel 上传')
      .optional(),
  })
  .strict();

const batchProductSchema = z.object({
  productIds: z.array(z.coerce.number().int().positive()).min(1).max(100),
  status: z.enum(['active', 'inactive']).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  priceCents: z.coerce.number().int().min(1).max(10_000_000).optional(),
  maxPerOrder: z.coerce.number().int().min(1).max(500).optional(),
});

export const batchDeleteProductsSchema = z
  .object({
    productIds: z
      .array(z.coerce.number().int().positive())
      .min(1, '请至少选择 1 个要删除的商品 SKU')
      .max(100, '单次最多批量删除 100 个商品 SKU'),
  })
  .strict();

const voidKeysSchema = z.object({
  cardKeyIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
});

const refundSchema = z.object({
  refundAmountCents: z.coerce.number().int().min(1, '退款金额须至少为 1 分'),
  refundReason: z.string().trim().max(250).default('管理员后台发起退款'),
  outRequestNo: z.string().trim().max(64).optional(),
});

const refundQuerySchema = z.object({
  outRequestNo: z.string().trim().min(4, '请提供退款请求号 out_request_no').max(64),
});

const testEmailSchema = z.object({
  recipientEmail: z.string().trim().email('请输入有效的测试收件邮箱').max(160),
});

const restockEmailSettingsSchema = z.object({
  recipientEmail: z.string().max(320),
});

const restockTestEmailSchema = z.object({
  recipientEmail: z.string().max(320).optional(),
});

const reissueOrderSchema = z.object({
  quantity: z.coerce.number().int().min(1, '补发数量至少为 1').max(20, '单次最多补发 20 条').default(1),
  reason: z.string().trim().min(2, '请填写售后补发原因').max(160),
  resendEmail: z.boolean().optional().default(true),
});

const siteConfigUpdateSchema = z.object({
  siteNoticeEnabled: z.boolean().optional(),
  siteNoticeTitle: z.string().trim().min(1).max(60).optional(),
  siteNoticeItems: z.array(z.string().trim().min(1).max(240)).min(1).max(8).optional(),
  supportLabel: z.string().trim().min(1).max(60).optional(),
  supportUrl: z.string().trim().min(5).max(500).optional(),
  cardKeyUsageUrl: z.string().trim().min(5).max(500).optional(),
  sheerIdVideoUrl: z.string().trim().min(2).max(500).optional(),
  allowGuestCheckout: z.boolean().optional(),
  maxPendingOrdersPerUser: z.coerce.number().int().min(1).max(10).optional(),
  maxPendingOrdersPerIp: z.coerce.number().int().min(1).max(20).optional(),
});

const couponCreateSchema = z.object({
  code: z
    .string()
    .trim()
    .min(3, '优惠码至少 3 位')
    .max(40, '优惠码最多 40 位')
    .regex(/^[A-Za-z0-9_-]+$/, '优惠码仅支持字母、数字、下划线和短横线'),
  name: z.string().trim().max(120).default(''),
  discountType: z.enum(['fixed', 'percent']),
  discountValue: z.coerce.number().int().min(1),
  minOrderCents: z.coerce.number().int().min(0).max(10_000_000).default(0),
  maxUses: z.coerce.number().int().min(0).max(1_000_000).default(0),
  productId: z.coerce.number().int().positive().nullable().optional(),
  status: z.enum(['active', 'inactive']).default('active'),
  expiresAt: z.string().trim().nullable().optional(),
});

const couponStatusSchema = z.object({
  status: z.enum(['active', 'inactive']),
});

adminRoutes.get('/email/status', (_req, res) => {
  res.json(getEmailRuntimeStatus());
});

adminRoutes.get('/email/restock-settings', async (_req, res, next) => {
  try {
    const [settings, recentAlerts, recentOrderAlerts] = await Promise.all([
      getAdminRestockAlertSettings(),
      listRecentStockoutNotifications(20),
      listRecentAdminOrderNotifications(20),
    ]);
    res.json({ settings, recentAlerts, recentOrderAlerts });
  } catch (err) {
    next(err);
  }
});

adminRoutes.put('/email/restock-settings', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = restockEmailSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '管理员通知邮箱参数无效',
      });
      return;
    }
    const result = await updateAdminRestockAlertSettings({
      recipientEmail: parsed.data.recipientEmail,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    const [recentAlerts, recentOrderAlerts] = await Promise.all([
      listRecentStockoutNotifications(20),
      listRecentAdminOrderNotifications(20),
    ]);
    res.json({ ...result, recentAlerts, recentOrderAlerts });
  } catch (err) {
    if (err instanceof EmailServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.post('/email/restock-test', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = restockTestEmailSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '测试收件邮箱参数无效',
      });
      return;
    }
    const result = await sendAdminRestockTestEmail({
      recipientEmail: parsed.data.recipientEmail,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof EmailServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.post('/email/test', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = testEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '收件邮箱格式无效',
      });
      return;
    }
    const result = await sendAdminTestEmail({
      recipientEmail: parsed.data.recipientEmail,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof EmailServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/overview', async (_req, res, next) => {
  try {
    const data = await getAdminOverview();
    res.json(data);
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/orders', async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
    const page = req.query.page !== undefined ? Number(req.query.page) : undefined;
    const pageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;
    const data = await listAdminOrders({
      status,
      search,
      startDate,
      endDate,
      page,
      pageSize,
      limit,
      offset,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/orders/export', async (req: AuthenticatedRequest, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
    const exported = await exportAdminOrdersExcel(
      { status, search, startDate, endDate },
      req.user!,
      getClientIp(req)
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.buffer);
  } catch (err) {
    next(err);
  }
});

adminRoutes.post('/orders/:orderNo/reissue', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const parsed = reissueOrderSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '售后补发参数无效',
      });
      return;
    }
    const result = await reissueOrderKeys({
      orderNo,
      quantity: parsed.data.quantity,
      reason: parsed.data.reason,
      resendEmail: parsed.data.resendEmail,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AdminError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/site-config', async (_req, res, next) => {
  try {
    const config = await getSiteConfig();
    res.json({ config });
  } catch (err) {
    next(err);
  }
});

adminRoutes.put('/site-config', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = siteConfigUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '站点配置参数无效',
      });
      return;
    }
    const config = await updateSiteConfig(parsed.data, req.user!, getClientIp(req));
    res.json({ config, message: '站点配置已保存并立即生效' });
  } catch (err) {
    if (err instanceof SiteConfigError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/coupons', async (_req, res, next) => {
  try {
    const coupons = await listAdminCoupons();
    res.json({ coupons });
  } catch (err) {
    next(err);
  }
});

adminRoutes.post('/coupons', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = couponCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '优惠码参数无效',
      });
      return;
    }
    const coupon = await createAdminCoupon(parsed.data, req.user!, getClientIp(req));
    res.status(201).json({ coupon });
  } catch (err) {
    if (err instanceof MarketingError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.patch('/coupons/:id', async (req: AuthenticatedRequest, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '优惠码 ID 无效' });
      return;
    }
    const parsed = couponStatusSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: '状态参数无效' });
      return;
    }
    const coupon = await toggleAdminCouponStatus(id, parsed.data.status, req.user!, getClientIp(req));
    res.json({ coupon });
  } catch (err) {
    if (err instanceof MarketingError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.delete('/coupons/:id', async (req: AuthenticatedRequest, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '优惠码 ID 无效' });
      return;
    }
    const result = await deleteAdminCoupon(id, req.user!, getClientIp(req));
    res.json(result);
  } catch (err) {
    if (err instanceof MarketingError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/restock-subscriptions', async (_req, res, next) => {
  try {
    const subscriptions = await listAdminRestockSubscriptions();
    res.json({ subscriptions });
  } catch (err) {
    next(err);
  }
});

// Admin Alipay lifecycle operations: Query / Close / Refund / Refund Query
adminRoutes.post('/orders/:orderNo/query', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const result = await queryAlipayAndSyncOrder({
      orderNo,
      user: req.user,
      bypassOwnershipCheck: true,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError || err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.post('/orders/:orderNo/close', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const result = await closeAlipayTradeAndCancelOrder({
      orderNo,
      user: req.user,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError || err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/orders/:orderNo/refunds', async (req, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM orders WHERE order_no = ? LIMIT 1',
      [orderNo.toUpperCase()]
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'ORDER_NOT_FOUND', message: '订单不存在' });
      return;
    }
    const refunds = await fetchOrderRefunds(Number(rows[0].id));
    res.json({ refunds });
  } catch (err) {
    next(err);
  }
});

adminRoutes.post('/orders/:orderNo/refund', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const parsed = refundSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '退款参数无效',
      });
      return;
    }
    const result = await refundAlipayOrder({
      orderNo,
      ...parsed.data,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError || err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.post('/orders/:orderNo/refund-query', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const parsed = refundQuerySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '缺少退款请求号',
      });
      return;
    }
    const result = await queryAlipayRefundStatus({
      orderNo,
      outRequestNo: parsed.data.outRequestNo,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof OrderError || err instanceof AlipayServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof AlipayConfigError) {
      res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.post('/orders/:orderNo/resend-email', async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderNo = Array.isArray(req.params.orderNo) ? req.params.orderNo[0] : req.params.orderNo;
    const result = await resendOrderEmailByOrderNo({
      orderNo,
      admin: req.user!,
      ipAddress: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof EmailServiceError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

adminRoutes.get('/users', async (_req, res, next) => {
  try {
    const users = await listAdminUsers();
    res.json({ users });
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/products', async (req, res, next) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const page = req.query.page !== undefined ? Number(req.query.page) : undefined;
    const pageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : undefined;
    const data = await listAdminProducts({ search, status, page, pageSize });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

adminRoutes.post('/products', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = productCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '商品参数无效',
      });
      return;
    }
    const product = await createProduct(parsed.data, req.user!, getClientIp(req));
    res.status(201).json({ product });
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.patch('/products/batch', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = batchProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '批量设置参数无效',
      });
      return;
    }
    const result = await batchConfigureProducts(parsed.data, req.user!, getClientIp(req));
    res.json(result);
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.post('/products/batch-delete', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = batchDeleteProductsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '批量删除参数无效',
      });
      return;
    }
    const result = await deleteProducts(parsed.data.productIds, req.user!, getClientIp(req), {
      singleMode: false,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.delete('/products/:id', async (req: AuthenticatedRequest, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '商品 ID 无效' });
      return;
    }
    const result = await deleteProducts([id], req.user!, getClientIp(req), { singleMode: true });
    res.json(result);
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.patch('/products/:id', async (req: AuthenticatedRequest, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '商品 ID 无效' });
      return;
    }
    const parsed = productUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '修改参数无效',
      });
      return;
    }
    const result = await updateProduct(id, parsed.data, req.user!, getClientIp(req));
    res.json(result);
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.get('/keys', async (req, res, next) => {
  try {
    const productId = req.query.productId ? Number(req.query.productId) : undefined;
    const skuSearch = typeof req.query.skuSearch === 'string' ? req.query.skuSearch : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const batchNo = typeof req.query.batchNo === 'string' ? req.query.batchNo : undefined;
    const page = req.query.page !== undefined ? Number(req.query.page) : undefined;
    const pageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;

    const data = await listAdminCardKeys({
      productId,
      skuSearch,
      status,
      batchNo,
      page,
      pageSize,
      limit,
      offset,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

adminRoutes.post('/keys/:id/reveal', async (req: AuthenticatedRequest, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'INVALID_ID', message: '卡密 ID 无效' });
      return;
    }
    const revealed = await revealCardKeyPlaintext(id, req.user!, getClientIp(req));
    res.json(revealed);
  } catch (err) {
    if (err instanceof AdminError) {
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

adminRoutes.post('/keys/void', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = voidKeysSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: '请选择要作废的卡密' });
      return;
    }
    const result = await voidAvailableCardKeys(parsed.data.cardKeyIds, req.user!, getClientIp(req));
    res.json(result);
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/excel/template', async (req, res, next) => {
  try {
    const mode = req.query.mode === 'single_sku' ? 'single_sku' : 'multi_sku_upsert';
    const buf = await buildExcelTemplateBuffer(mode);
    const filename =
      mode === 'single_sku'
        ? 'keyvault-single-sku-template.xlsx'
        : 'keyvault-batch-sku-keys-template.xlsx';

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

adminRoutes.post(
  '/excel/import',
  upload.single('file'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'FILE_REQUIRED', message: '请上传 .xlsx 或 .csv 文件' });
        return;
      }

      const mode = req.body.mode === 'single_sku' ? 'single_sku' : 'multi_sku_upsert';
      const targetProductId = req.body.targetProductId ? Number(req.body.targetProductId) : undefined;
      const dryRun = req.body.dryRun === 'true' || req.body.dryRun === true;

      const report = await importExcelCardKeys({
        fileBuffer: req.file.buffer,
        filename: req.file.originalname,
        mode,
        targetProductId,
        dryRun,
        admin: req.user!,
        ip: getClientIp(req),
      });

      res.json({ report });
    } catch (err) {
      if (err instanceof AdminError) {
        res.status(err.statusCode).json({ error: err.code, message: err.message });
        return;
      }
      next(err);
    }
  }
);

adminRoutes.get('/batches', async (_req, res, next) => {
  try {
    const batches = await listImportBatches();
    res.json({ batches });
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/audit-logs', async (_req, res, next) => {
  try {
    const logs = await listAuditLogs(80);
    res.json({ logs });
  } catch (err) {
    next(err);
  }
});

adminRoutes.get('/cache/stats', (_req, res) => {
  res.json({ metrics: cacheGuard.getMetrics() });
});

adminRoutes.post('/cache/rebuild-bloom', async (_req, res, next) => {
  try {
    const stats = await warmUpBloomFilter();
    res.json({ ok: true, warmed: stats, metrics: cacheGuard.getMetrics() });
  } catch (err) {
    next(err);
  }
});

/**
 * Safe built-in diagnostic drill in Admin Console so operators can verify
 * anti-penetration (Bloom Filter) & anti-breakdown (SingleFlight) live in real time.
 */
adminRoutes.post('/cache/drill', async (_req, res, next) => {
  try {
    const before = cacheGuard.getMetrics();
    // 1. Fire 20 bogus non-existent SKU lookups -> blocked at Bloom Filter with 0 DB hits
    const bogusCalls = Array.from({ length: 20 }, (_, i) =>
      getProductByIdOrSku(`NONEXISTENT-PROBE-${Date.now()}-${i}`)
    );
    await Promise.all(bogusCalls);

    // 2. Evict hot product #1 cache and fire 15 simultaneous misses -> SingleFlight coalesces into 1 DB read
    await cacheGuard.invalidate('product:id:1');
    const hotBurst = Array.from({ length: 15 }, () => getProductByIdOrSku('1'));
    await Promise.all(hotBurst);

    const after = cacheGuard.getMetrics();
    res.json({
      drill: {
        penetrationBlockedDelta:
          after.bloomRejectedPenetrations - before.bloomRejectedPenetrations,
        singleFlightCoalescedDelta:
          after.singleFlightCoalescedBreakdown - before.singleFlightCoalescedBreakdown,
        dbQueriesSavedDelta: after.dbQueriesSaved - before.dbQueriesSaved,
      },
      metrics: after,
    });
  } catch (err) {
    next(err);
  }
});
