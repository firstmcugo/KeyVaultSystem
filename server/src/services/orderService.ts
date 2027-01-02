import crypto from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AuthUser,
  DeliveredKeyItem,
  OrderDTO,
  OrderEmailNotificationDTO,
  OrderRefundDTO,
  OrderStatus,
} from '../../../shared/types.js';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { decryptCardKey, generateOrderNo } from '../security/crypto.js';
import { hashPassword, verifyPassword } from '../security/auth.js';
import {
  BLOOM_ORDER_EMAIL,
  BLOOM_ORDER_NO,
  ensureProductTypeSchema,
  refreshStockAndBroadcast,
} from './catalogService.js';
import { recordAuditLog } from './authService.js';
import {
  fetchOrderEmailNotification,
  fetchOrderEmailNotificationMap,
  scheduleAdminOrderPaidEmail,
  scheduleOrderPaymentEmail,
  scheduleProductStockoutEmailIfSoldOut,
} from './emailService.js';
import { getSiteConfig } from './siteSettingsService.js';
import {
  calculateOrderPricing,
  ensureMarketingSchema,
  MarketingError,
  parseTierPricingJson,
  releaseCouponInTx,
  reserveCouponInTx,
} from './marketingService.js';

export class OrderError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function mapOrderRow(
  row: RowDataPacket,
  deliveredKeys?: DeliveredKeyItem[],
  refunds?: OrderRefundDTO[],
  emailNotification?: OrderEmailNotificationDTO | null
): OrderDTO {
  return {
    id: Number(row.id),
    orderNo: String(row.order_no),
    userId: row.user_id !== null ? Number(row.user_id) : null,
    buyerUsername: row.buyer_username_snapshot ? String(row.buyer_username_snapshot) : null,
    contactEmail: String(row.contact_email),
    productId: Number(row.product_id),
    skuCode: String(row.sku_code_snapshot),
    productName: String(row.product_name_snapshot),
    productType: row.product_type === 'account' ? 'account' : 'card_key',
    unitPriceCents: Number(row.unit_price_cents),
    quantity: Number(row.quantity),
    originalAmountCents:
      row.original_amount_cents !== null && row.original_amount_cents !== undefined
        ? Number(row.original_amount_cents)
        : Number(row.unit_price_cents) * Number(row.quantity),
    discountCents: Number(row.discount_cents ?? 0),
    couponCode: row.coupon_code ? String(row.coupon_code) : null,
    totalAmountCents: Number(row.total_amount_cents),
    refundedAmountCents: Number(row.refunded_amount_cents ?? 0),
    status: row.status as OrderStatus,
    paymentChannel: String(row.payment_channel),
    paymentTradeNo: row.payment_trade_no ? String(row.payment_trade_no) : null,
    expiresAt: new Date(row.expires_at).toISOString(),
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    ...(deliveredKeys ? { deliveredKeys } : {}),
    ...(refunds ? { refunds } : {}),
    ...(emailNotification !== undefined ? { emailNotification } : {}),
  };
}

export async function fetchDeliveredKeys(
  conn: PoolConnection | typeof pool,
  orderId: number
): Promise<DeliveredKeyItem[]> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT oi.card_key_id, oi.delivered_at, ck.key_code_encrypted, ck.key_mask, ck.remark
     FROM order_items oi
     INNER JOIN card_keys ck ON ck.id = oi.card_key_id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC`,
    [orderId]
  );

  return rows.map((r) => ({
    cardKeyId: Number(r.card_key_id),
    keyCode: decryptCardKey(String(r.key_code_encrypted)),
    keyMask: String(r.key_mask),
    remark: String(r.remark ?? ''),
    deliveredAt: new Date(r.delivered_at).toISOString(),
  }));
}

export async function fetchOrderRefunds(orderId: number): Promise<OrderRefundDTO[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM order_refunds WHERE order_id = ? ORDER BY created_at DESC`,
    [orderId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    orderNo: String(r.order_no),
    outRequestNo: String(r.out_request_no),
    tradeNo: r.trade_no ? String(r.trade_no) : null,
    refundAmountCents: Number(r.refund_amount_cents),
    refundReason: String(r.refund_reason ?? ''),
    status: r.status as 'pending' | 'success' | 'failed',
    fundChange: r.fund_change ? String(r.fund_change) : null,
    alipayRefundStatus: r.alipay_refund_status ? String(r.alipay_refund_status) : null,
    operatorUsername: String(r.operator_username ?? 'admin'),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
}

export async function assertOrderAccess(
  orderRow: RowDataPacket,
  input: { querySecret?: string; user?: AuthUser }
): Promise<void> {
  const isAuthorizedUser =
    input.user?.role === 'admin' ||
    (input.user && orderRow.user_id !== null && Number(orderRow.user_id) === input.user.id);
  if (isAuthorizedUser) return;

  if (!input.querySecret) {
    throw new OrderError(401, 'QUERY_SECRET_REQUIRED', '请输入下单时设置的提取密码以访问订单');
  }
  const ok = await verifyPassword(input.querySecret, String(orderRow.query_secret_hash));
  if (!ok) {
    throw new OrderError(403, 'INVALID_QUERY_SECRET', '提取密码错误，无法访问该订单');
  }
}

/**
 * Create an Alipay order with strict concurrency protection:
 * - Idempotency-Key deduplication
 * - MySQL InnoDB transaction + `FOR UPDATE SKIP LOCKED` row allocation (zero oversell)
 * - Materialized `products.stock_count` atomic decrement
 * - Immediate cache invalidation + SSE real-time stock push to storefront
 */
export async function createOrder(input: {
  productId: number;
  quantity: number;
  contactEmail: string;
  querySecret?: string;
  couponCode?: string;
  idempotencyKey: string;
  paymentChannel: 'alipay';
  user?: AuthUser;
  clientIp: string;
}): Promise<{ order: OrderDTO; idempotentReplay: boolean }> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();

  const [existingIdem] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE idempotency_key = ? LIMIT 1',
    [input.idempotencyKey]
  );
  if (existingIdem.length > 0) {
    const existingRow = existingIdem[0];
    const keys =
      existingRow.status === 'delivered'
        ? await fetchDeliveredKeys(pool, Number(existingRow.id))
        : undefined;
    return {
      order: mapOrderRow(existingRow, keys),
      idempotentReplay: true,
    };
  }

  const siteConfig = await getSiteConfig();
  if (!input.user && !siteConfig.allowGuestCheckout) {
    throw new OrderError(401, 'UNAUTHENTICATED', '当前商店已开启登录后购买，请先登录账号');
  }

  const trimmedSecret = input.querySecret?.trim() || '';
  if (!input.user && trimmedSecret.length < 4) {
    throw new OrderError(400, 'QUERY_SECRET_REQUIRED', '游客快捷下单请设置 4~32 位查单提取密码');
  }
  const effectiveSecret =
    trimmedSecret.length >= 4 ? trimmedSecret : crypto.randomBytes(12).toString('hex');
  const querySecretHash = await hashPassword(effectiveSecret);

  const txResult = await withTransaction(async (conn) => {
    // Anti-hoarding guard: cap concurrent unpaid pending_payment orders per user and per IP
    if (input.user && input.user.role !== 'admin') {
      const [userPendingRows] = await conn.query<RowDataPacket[]>(
        `SELECT order_no
         FROM orders
         WHERE user_id = ? AND status = 'pending_payment' AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [input.user.id]
      );
      if (userPendingRows.length >= siteConfig.maxPendingOrdersPerUser) {
        throw new OrderError(
          429,
          'TOO_MANY_PENDING_ORDERS',
          `您当前已有 ${userPendingRows.length} 笔待支付订单（上限 ${siteConfig.maxPendingOrdersPerUser} 笔），请先前往「订单管理 → 待支付订单」完成付款或取消释放库存后再下新单`,
          {
            activePendingCount: userPendingRows.length,
            maxAllowed: siteConfig.maxPendingOrdersPerUser,
            existingOrderNos: userPendingRows.map((r) => String(r.order_no)),
          }
        );
      }
    }

    if (input.clientIp && input.clientIp !== 'unknown' && input.user?.role !== 'admin') {
      const ipCap = input.user
        ? siteConfig.maxPendingOrdersPerIp
        : Math.min(2, siteConfig.maxPendingOrdersPerIp);
      const [ipPendingRows] = await conn.query<RowDataPacket[]>(
        `SELECT order_no
         FROM orders
         WHERE client_ip = ? AND status = 'pending_payment' AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [input.clientIp]
      );
      if (ipPendingRows.length >= ipCap) {
        throw new OrderError(
          429,
          'TOO_MANY_PENDING_ORDERS',
          `当前网络存在 ${ipPendingRows.length} 笔未支付锁库订单（上限 ${ipCap} 笔），请先完成支付或等待/取消后再下新单`,
          {
            activePendingCount: ipPendingRows.length,
            maxAllowed: ipCap,
            existingOrderNos: ipPendingRows.map((r) => String(r.order_no)),
          }
        );
      }
    }

    const [prodRows] = await conn.query<RowDataPacket[]>(
      `SELECT id, sku_code, name, price_cents, stock_count, max_per_order, status, product_type, tier_pricing_json
       FROM products
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [input.productId]
    );

    const product = prodRows[0];
    if (!product || product.status !== 'active') {
      throw new OrderError(404, 'PRODUCT_UNAVAILABLE', '所选商品不存在或已下架');
    }

    const productType = product.product_type === 'account' ? 'account' : 'card_key';
    const unitLabel = productType === 'account' ? '个' : '张';

    const maxPerOrder = Number(product.max_per_order);
    if (input.quantity > maxPerOrder) {
      throw new OrderError(
        400,
        'EXCEEDS_MAX_PER_ORDER',
        `该商品单笔最多购买 ${maxPerOrder} ${unitLabel}`
      );
    }

    const currentStock = Number(product.stock_count);
    if (currentStock <= 0) {
      throw new OrderError(409, 'OUT_OF_STOCK', '当前商品库存已售罄，无法下单', {
        availableStock: 0,
      });
    }
    if (currentStock < input.quantity) {
      throw new OrderError(
        409,
        'INSUFFICIENT_STOCK',
        `当前可用库存仅剩 ${currentStock} ${unitLabel}，不足以下单 ${input.quantity} ${unitLabel}`,
        { availableStock: currentStock }
      );
    }

    const unitPriceCents = Number(product.price_cents);
    const tierPricing = parseTierPricingJson(product.tier_pricing_json);
    const cleanCouponCode = input.couponCode?.trim().toUpperCase() || '';

    let pricing;
    try {
      pricing = cleanCouponCode
        ? await reserveCouponInTx(conn, {
            couponCode: cleanCouponCode,
            productId: input.productId,
            unitPriceCents,
            quantity: input.quantity,
            tierPricing,
          })
        : calculateOrderPricing({
            unitPriceCents,
            quantity: input.quantity,
            productId: input.productId,
            tierPricing,
            coupon: null,
          });
    } catch (err) {
      if (err instanceof MarketingError) {
        throw new OrderError(err.statusCode, err.code, err.message);
      }
      throw err;
    }

    const [keyRows] = await conn.query<RowDataPacket[]>(
      `SELECT id
       FROM card_keys
       WHERE product_id = ? AND status = 'available'
       ORDER BY id ASC
       LIMIT ?
       FOR UPDATE SKIP LOCKED`,
      [input.productId, input.quantity]
    );

    if (keyRows.length < input.quantity) {
      const [actualRows] = await conn.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM card_keys WHERE product_id = ? AND status = 'available'`,
        [input.productId]
      );
      const actualAvailable = Number(actualRows[0]?.cnt ?? 0);
      await conn.query('UPDATE products SET stock_count = ? WHERE id = ?', [
        actualAvailable,
        input.productId,
      ]);
      throw new OrderError(
        409,
        'INSUFFICIENT_STOCK',
        actualAvailable === 0
          ? '库存刚刚已被抢空，请刷新后重试'
          : `并发抢购后可用库存仅剩 ${actualAvailable} ${unitLabel}，请调整数量`,
        { availableStock: actualAvailable }
      );
    }

    const allocatedIds = keyRows.map((k) => Number(k.id));
    const totalAmountCents = pricing.finalAmountCents;
    const orderNo = generateOrderNo();

    const [orderInsert] = await conn.query<ResultSetHeader>(
      `INSERT INTO orders
        (order_no, idempotency_key, user_id, buyer_username_snapshot, contact_email,
         query_secret_hash, product_id, sku_code_snapshot, product_name_snapshot,
         product_type, unit_price_cents, quantity, original_amount_cents, discount_cents, coupon_code,
         total_amount_cents, status, payment_channel, client_ip, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', 'alipay', ?,
               DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
      [
        orderNo,
        input.idempotencyKey,
        input.user?.id ?? null,
        input.user?.username ?? null,
        input.contactEmail.trim().toLowerCase(),
        querySecretHash,
        input.productId,
        String(product.sku_code),
        String(product.name),
        productType,
        unitPriceCents,
        input.quantity,
        pricing.originalAmountCents,
        pricing.totalDiscountCents,
        pricing.couponCode,
        totalAmountCents,
        input.clientIp,
        env.ORDER_EXPIRE_MINUTES,
      ]
    );
    const orderId = orderInsert.insertId;

    await conn.query(
      `UPDATE card_keys
       SET status = 'locked',
           order_id = ?,
           locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE)
       WHERE id IN (?)`,
      [orderId, env.ORDER_EXPIRE_MINUTES, allocatedIds]
    );

    const [stockUpdate] = await conn.query<ResultSetHeader>(
      `UPDATE products
       SET stock_count = stock_count - ?, version = version + 1
       WHERE id = ? AND stock_count >= ?`,
      [input.quantity, input.productId, input.quantity]
    );
    if (stockUpdate.affectedRows !== 1) {
      throw new OrderError(409, 'STOCK_CONFLICT', '库存状态发生变化，请重新下单');
    }

    const [createdOrderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE id = ? LIMIT 1',
      [orderId]
    );

    return {
      order: mapOrderRow(createdOrderRows[0]),
      productId: Number(product.id),
      skuCode: String(product.sku_code),
    };
  });

  cacheGuard.registerValidKey(BLOOM_ORDER_NO(txResult.order.orderNo));
  cacheGuard.registerValidKey(BLOOM_ORDER_EMAIL(txResult.order.contactEmail));
  await cacheGuard.invalidate(
    `order:meta:${txResult.order.orderNo.toUpperCase()}`,
    `order:email:exists:${txResult.order.contactEmail.toLowerCase()}`
  );

  await refreshStockAndBroadcast('order_reserved', [
    { id: txResult.productId, skuCode: txResult.skuCode },
  ]);

  return {
    order: txResult.order,
    idempotentReplay: false,
  };
}

/**
 * Atomically mark an order paid and deliver its reserved card keys ONLY after
 * Alipay async notify signature verification OR verified `alipay.trade.query` response.
 * Idempotent across repeated notifications & concurrent query calls.
 */
export async function markOrderPaidAndDeliverByAlipay(input: {
  orderNo: string;
  alipayTradeNo: string;
  source: 'alipay_notify' | 'alipay_query';
  ipAddress?: string;
}): Promise<{ order: OrderDTO; idempotentReplay: boolean }> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();

  const txResult = await withTransaction(async (conn) => {
    const [orderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_no = ? LIMIT 1 FOR UPDATE',
      [normalizedOrderNo]
    );

    const orderRow = orderRows[0];
    if (!orderRow) {
      throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
    }

    const orderId = Number(orderRow.id);

    // Idempotent replay: already delivered or refunded
    if (orderRow.status === 'delivered' || orderRow.status === 'refunded') {
      const deliveredKeys = await fetchDeliveredKeys(conn, orderId);
      return {
        order: mapOrderRow(orderRow, deliveredKeys),
        idempotentReplay: true,
        productId: Number(orderRow.product_id),
        skuCode: String(orderRow.sku_code_snapshot),
      };
    }

    const requiredQty = Number(orderRow.quantity);

    // Primary path: consume keys/accounts already locked for this order
    let [allocatedKeys] = await conn.query<RowDataPacket[]>(
      `SELECT id
       FROM card_keys
       WHERE order_id = ? AND status = 'locked'
       ORDER BY id ASC
       FOR UPDATE`,
      [orderId]
    );

    // Edge recovery: if an expired/cancelled order still received verified late payment from Alipay,
    // attempt to re-allocate fresh available keys safely so buyer never loses paid goods.
    let reallocatedFromAvailable = false;
    if (allocatedKeys.length < requiredQty) {
      const needed = requiredQty - allocatedKeys.length;
      const [freshKeys] = await conn.query<RowDataPacket[]>(
        `SELECT id
         FROM card_keys
         WHERE product_id = ? AND status = 'available'
         ORDER BY id ASC
         LIMIT ?
         FOR UPDATE SKIP LOCKED`,
        [orderRow.product_id, needed]
      );
      if (freshKeys.length < needed) {
        // Record paid status cleanly for manual fulfillment/refund without losing payment proof
        await conn.query(
          `UPDATE orders
           SET status = 'paid',
               payment_trade_no = COALESCE(payment_trade_no, ?),
               paid_at = COALESCE(paid_at, NOW())
           WHERE id = ?`,
          [input.alipayTradeNo, orderId]
        );
        const [paidRows] = await conn.query<RowDataPacket[]>(
          'SELECT * FROM orders WHERE id = ? LIMIT 1',
          [orderId]
        );
        return {
          order: mapOrderRow(paidRows[0]),
          idempotentReplay: false,
          productId: Number(orderRow.product_id),
          skuCode: String(orderRow.sku_code_snapshot),
          stockShortageOnLatePay: true,
        };
      }

      const freshIds = freshKeys.map((k) => Number(k.id));
      await conn.query(
        `UPDATE card_keys SET status = 'locked', order_id = ? WHERE id IN (?)`,
        [orderId, freshIds]
      );
      await conn.query(
        'UPDATE products SET stock_count = GREATEST(0, stock_count - ?), version = version + 1 WHERE id = ?',
        [freshIds.length, orderRow.product_id]
      );
      allocatedKeys = [...allocatedKeys, ...freshKeys];
      reallocatedFromAvailable = true;
    }

    const keyIds = allocatedKeys.map((k) => Number(k.id));

    await conn.query(
      `UPDATE card_keys
       SET status = 'sold', sold_at = NOW(), locked_until = NULL
       WHERE id IN (?) AND order_id = ? AND status = 'locked'`,
      [keyIds, orderId]
    );

    const itemValues = keyIds.map((kid) => [orderId, kid]);
    await conn.query('INSERT IGNORE INTO order_items (order_id, card_key_id) VALUES ?', [itemValues]);

    await conn.query(
      `UPDATE orders
       SET status = 'delivered',
           payment_trade_no = COALESCE(payment_trade_no, ?),
           paid_at = COALESCE(paid_at, NOW()),
           delivered_at = NOW()
       WHERE id = ?`,
      [input.alipayTradeNo, orderId]
    );

    await conn.query('UPDATE products SET sold_count = sold_count + ? WHERE id = ?', [
      requiredQty,
      orderRow.product_id,
    ]);

    const [updatedOrderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE id = ? LIMIT 1',
      [orderId]
    );
    const deliveredKeys = await fetchDeliveredKeys(conn, orderId);

    return {
      order: mapOrderRow(updatedOrderRows[0], deliveredKeys),
      idempotentReplay: false,
      productId: Number(orderRow.product_id),
      skuCode: String(orderRow.sku_code_snapshot),
      reallocatedFromAvailable,
    };
  });

  if (!txResult.idempotentReplay) {
    await refreshStockAndBroadcast(
      txResult.reallocatedFromAvailable ? 'order_late_paid_delivered' : 'order_delivered',
      [{ id: txResult.productId, skuCode: txResult.skuCode }]
    );
    await recordAuditLog({
      actorId: txResult.order.userId,
      actorUsername: txResult.order.buyerUsername ?? txResult.order.contactEmail,
      actorRole: txResult.order.userId ? 'user' : 'guest',
      action:
        input.source === 'alipay_notify'
          ? 'ALIPAY_NOTIFY_DELIVERED'
          : 'ALIPAY_QUERY_DELIVERED',
      targetType: 'order',
      targetId: txResult.order.orderNo,
      detail: {
        alipayTradeNo: input.alipayTradeNo,
        skuCode: txResult.skuCode,
        quantity: txResult.order.quantity,
        totalAmountCents: txResult.order.totalAmountCents,
      },
      ipAddress: input.ipAddress,
    });

    const emailEvent = txResult.stockShortageOnLatePay
      ? 'order_paid_pending_fulfillment'
      : 'order_delivered';
    txResult.order.emailNotification = await scheduleOrderPaymentEmail(txResult.order, emailEvent);

    void scheduleAdminOrderPaidEmail(txResult.order, emailEvent);

    void scheduleProductStockoutEmailIfSoldOut({
      productId: txResult.productId,
      triggerReason: txResult.stockShortageOnLatePay
        ? 'late_pay_stock_shortage'
        : 'order_delivered',
      triggerOrderNo: txResult.order.orderNo,
    });
  } else {
    txResult.order.emailNotification = await fetchOrderEmailNotification(txResult.order.id);
  }

  return { order: txResult.order, idempotentReplay: txResult.idempotentReplay };
}

/**
 * Release locked card keys and close a local pending_payment order (cancelled or expired).
 */
export async function releasePendingOrderRecord(
  orderNo: string,
  targetStatus: 'cancelled' | 'expired'
): Promise<{ order: OrderDTO; changed: boolean }> {
  const normalizedOrderNo = orderNo.trim().toUpperCase();

  const txResult = await withTransaction(async (conn) => {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_no = ? LIMIT 1 FOR UPDATE',
      [normalizedOrderNo]
    );
    const orderRow = rows[0];
    if (!orderRow) {
      throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
    }

    if (orderRow.status !== 'pending_payment') {
      const keys =
        orderRow.status === 'delivered'
          ? await fetchDeliveredKeys(conn, Number(orderRow.id))
          : undefined;
      return {
        order: mapOrderRow(orderRow, keys),
        changed: false,
        productId: Number(orderRow.product_id),
        skuCode: String(orderRow.sku_code_snapshot),
      };
    }

    const orderId = Number(orderRow.id);
    const [unlockRes] = await conn.query<ResultSetHeader>(
      `UPDATE card_keys
       SET status = 'available', order_id = NULL, locked_until = NULL
       WHERE order_id = ? AND status = 'locked'`,
      [orderId]
    );

    await conn.query('UPDATE orders SET status = ? WHERE id = ?', [targetStatus, orderId]);

    if (orderRow.coupon_code) {
      await releaseCouponInTx(conn, String(orderRow.coupon_code));
    }

    if (unlockRes.affectedRows > 0) {
      await conn.query(
        'UPDATE products SET stock_count = stock_count + ?, version = version + 1 WHERE id = ?',
        [unlockRes.affectedRows, orderRow.product_id]
      );
    }

    const [updatedRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE id = ? LIMIT 1',
      [orderId]
    );

    return {
      order: mapOrderRow(updatedRows[0]),
      changed: true,
      productId: Number(orderRow.product_id),
      skuCode: String(orderRow.sku_code_snapshot),
    };
  });

  if (txResult.changed) {
    await refreshStockAndBroadcast(`order_${targetStatus}_stock_released`, [
      { id: txResult.productId, skuCode: txResult.skuCode },
    ]);
  }

  return { order: txResult.order, changed: txResult.changed };
}

/**
 * Guest/buyer order lookup supporting BOTH order number (`orderNo`) and contact email (`email`),
 * protected by Bloom Filter + Null Cache + Query Secret verification.
 */
export async function lookupOrdersByIdentifier(input: {
  identifier: string;
  querySecret?: string;
  user?: AuthUser;
}): Promise<OrderDTO[]> {
  const raw = input.identifier.trim();

  // Branch A: Email + querySecret (or authenticated buyer matching email)
  if (raw.includes('@')) {
    const email = raw.toLowerCase();

    // Anti-penetration via Bloom Filter + short Null Cache on email existence
    const emailExists = await cacheGuard.getOrLoad<{ exists: true }>({
      cacheKey: `order:email:exists:${email}`,
      bloomKey: BLOOM_ORDER_EMAIL(email),
      ttlSeconds: 20,
      nullTtlSeconds: 45,
      loader: async () => {
        const [rows] = await pool.query<RowDataPacket[]>(
          'SELECT id FROM orders WHERE contact_email = ? LIMIT 1',
          [email]
        );
        return rows.length > 0 ? { exists: true } : null;
      },
    });

    if (!emailExists) {
      throw new OrderError(404, 'ORDER_NOT_FOUND', '未查询到该邮箱关联的订单记录');
    }

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM orders
       WHERE contact_email = ?
       ORDER BY created_at DESC
       LIMIT 20`,
      [email]
    );

    if (rows.length === 0) {
      throw new OrderError(404, 'ORDER_NOT_FOUND', '未查询到该邮箱关联的订单记录');
    }

    const secret = input.querySecret?.trim();
    const hasAnyOwnedByUser =
      input.user?.role === 'admin' ||
      (Boolean(input.user?.email) && input.user!.email!.toLowerCase() === email) ||
      Boolean(
        input.user &&
          rows.some((row) => row.user_id !== null && Number(row.user_id) === input.user!.id)
      );

    if (!hasAnyOwnedByUser && !secret) {
      throw new OrderError(401, 'QUERY_SECRET_REQUIRED', '使用邮箱查单时请输入下单设置的提取密码');
    }

    const emailMap = await fetchOrderEmailNotificationMap(rows.map((r) => Number(r.id)));
    const matched: OrderDTO[] = [];
    for (const row of rows) {
      const ownedByUser =
        input.user?.role === 'admin' ||
        (input.user && row.user_id !== null && Number(row.user_id) === input.user.id) ||
        (Boolean(input.user?.email) && input.user!.email!.toLowerCase() === email);

      let allowed = Boolean(ownedByUser);
      if (!allowed && secret) {
        allowed = await verifyPassword(secret, String(row.query_secret_hash));
      }

      if (allowed) {
        const orderId = Number(row.id);
        const deliveredKeys =
          row.status === 'delivered' || row.status === 'refunded'
            ? await fetchDeliveredKeys(pool, orderId)
            : undefined;
        matched.push(mapOrderRow(row, deliveredKeys, undefined, emailMap.get(orderId) ?? null));
      }
    }

    if (matched.length === 0) {
      throw new OrderError(403, 'INVALID_QUERY_SECRET', '提取密码错误，未匹配到该邮箱下可查看的订单');
    }

    return matched;
  }

  // Branch B: Exact Order Number lookup
  const normalizedOrderNo = raw.toUpperCase();

  const orderRow = await cacheGuard.getOrLoad<RowDataPacket>({
    cacheKey: `order:meta:${normalizedOrderNo}`,
    bloomKey: BLOOM_ORDER_NO(normalizedOrderNo),
    ttlSeconds: 15,
    nullTtlSeconds: 45,
    loader: async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
        [normalizedOrderNo]
      );
      return rows[0] ?? null;
    },
  });

  if (!orderRow) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', '未查询到该订单，请核对订单号');
  }

  const [freshRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
    [normalizedOrderNo]
  );
  const freshOrder = freshRows[0];
  if (!freshOrder) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', '未查询到该订单');
  }

  await assertOrderAccess(freshOrder, { querySecret: input.querySecret, user: input.user });

  const freshOrderId = Number(freshOrder.id);
  const deliveredKeys =
    freshOrder.status === 'delivered' || freshOrder.status === 'refunded'
      ? await fetchDeliveredKeys(pool, freshOrderId)
      : undefined;
  const emailNotif = await fetchOrderEmailNotification(freshOrderId);

  return [mapOrderRow(freshOrder, deliveredKeys, undefined, emailNotif)];
}

export async function lookupOrder(input: {
  orderNo: string;
  querySecret?: string;
  user?: AuthUser;
}): Promise<OrderDTO> {
  const list = await lookupOrdersByIdentifier({
    identifier: input.orderNo,
    querySecret: input.querySecret,
    user: input.user,
  });
  return list[0];
}

/**
 * List orders belonging to an authenticated buyer, including decrypted delivered keys.
 */
export async function listMyOrders(userId: number): Promise<OrderDTO[]> {
  await ensureProductTypeSchema();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
    [userId]
  );

  const emailMap = await fetchOrderEmailNotificationMap(rows.map((r) => Number(r.id)));
  const results: OrderDTO[] = [];
  for (const row of rows) {
    const orderId = Number(row.id);
    const keys =
      row.status === 'delivered' || row.status === 'refunded'
        ? await fetchDeliveredKeys(pool, orderId)
        : undefined;
    results.push(mapOrderRow(row, keys, undefined, emailMap.get(orderId) ?? null));
  }
  return results;
}

/**
 * Active pending-order reconciliation: queries recent unpaid orders against Alipay
 * every sweep cycle so payments are confirmed & card keys delivered promptly even when
 * no public notify_url is deployed or the buyer's browser stalls on Alipay's return page.
 */
export async function reconcileActivePendingOrders(
  reconcileOrder: (orderNo: string) => Promise<'PAID' | 'UNPAID'>
): Promise<number> {
  const [pendingRows] = await pool.query<RowDataPacket[]>(
    `SELECT order_no
     FROM orders
     WHERE status = 'pending_payment'
       AND expires_at >= NOW()
       AND created_at <= DATE_SUB(NOW(), INTERVAL 3 SECOND)
     ORDER BY created_at DESC
     LIMIT 15`
  );

  let confirmed = 0;
  for (const row of pendingRows) {
    try {
      const outcome = await reconcileOrder(String(row.order_no));
      if (outcome === 'PAID') {
        confirmed += 1;
      }
    } catch {
      // Ignore transient query errors; next cycle retries safely
    }
  }
  return confirmed;
}

/**
 * Background sweeper: before expiring overdue pending_payment orders, runs an active
 * Alipay compensation query (if Alipay config is present) so paid orders are never lost
 * when buyers close the browser or notify_url is omitted. Unpaid expired orders are closed
 * on Alipay (`alipay.trade.close`) and their locked keys are released back to stock.
 */
export async function expireOverdueOrders(hooks?: {
  reconcileBeforeExpire?: (orderNo: string) => Promise<'PAID' | 'UNPAID'>;
  closeRemoteTrade?: (orderNo: string) => Promise<void>;
}): Promise<number> {
  const [overdueRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, order_no
     FROM orders
     WHERE status = 'pending_payment' AND expires_at < NOW()
     ORDER BY expires_at ASC
     LIMIT 30`
  );

  if (overdueRows.length === 0) return 0;

  let releasedOrders = 0;

  for (const item of overdueRows) {
    const orderNo = String(item.order_no);
    try {
      // Compensation query before expiring: if buyer actually paid, deliver instead of expiring
      if (hooks?.reconcileBeforeExpire) {
        const outcome = await hooks.reconcileBeforeExpire(orderNo);
        if (outcome === 'PAID') {
          continue;
        }
      }

      if (hooks?.closeRemoteTrade) {
        await hooks.closeRemoteTrade(orderNo).catch(() => {});
      }

      const res = await releasePendingOrderRecord(orderNo, 'expired');
      if (res.changed) {
        releasedOrders += 1;
      }
    } catch (err) {
      console.error(`[ExpiryWorker] Failed processing overdue order ${orderNo}:`, err);
    }
  }

  return releasedOrders;
}
