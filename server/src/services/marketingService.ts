import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AuthUser,
  CouponAdminDTO,
  CouponDiscountType,
  OrderPricingPreviewDTO,
  RestockSubscriptionAdminDTO,
  TierPricingRule,
} from '../../../shared/types.js';
import { pool } from '../db/pool.js';
import { recordAuditLog, assertAllowedVerificationEmail } from './authService.js';

export class MarketingError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

let marketingSchemaEnsured = false;

export async function ensureMarketingSchema(): Promise<void> {
  if (marketingSchemaEnsured) return;

  // 1. products.tier_pricing_json
  const [prodCol] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'tier_pricing_json'
     LIMIT 1`
  );
  if (prodCol.length === 0) {
    await pool.query(
      `ALTER TABLE products ADD COLUMN tier_pricing_json TEXT NULL AFTER product_type`
    );
  }

  // 2. orders discount columns
  const [ordCols] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'
       AND COLUMN_NAME IN ('original_amount_cents', 'discount_cents', 'coupon_code')`
  );
  const existingOrdCols = new Set(ordCols.map((r) => String(r.COLUMN_NAME)));
  if (!existingOrdCols.has('original_amount_cents')) {
    await pool.query(
      `ALTER TABLE orders ADD COLUMN original_amount_cents BIGINT UNSIGNED NULL AFTER quantity`
    );
  }
  if (!existingOrdCols.has('discount_cents')) {
    await pool.query(
      `ALTER TABLE orders ADD COLUMN discount_cents BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER original_amount_cents`
    );
  }
  if (!existingOrdCols.has('coupon_code')) {
    await pool.query(
      `ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(40) NULL AFTER discount_cents`
    );
  }

  // 3. coupons table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS coupons (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      code VARCHAR(40) NOT NULL,
      name VARCHAR(120) NOT NULL DEFAULT '',
      discount_type ENUM('fixed', 'percent') NOT NULL DEFAULT 'fixed',
      discount_value INT UNSIGNED NOT NULL,
      min_order_cents INT UNSIGNED NOT NULL DEFAULT 0,
      max_uses INT UNSIGNED NOT NULL DEFAULT 0,
      used_count INT UNSIGNED NOT NULL DEFAULT 0,
      product_id BIGINT UNSIGNED NULL,
      status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
      expires_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_coupons_code (code),
      KEY idx_coupons_status_expires (status, expires_at),
      CONSTRAINT fk_coupons_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);

  // 4. restock_subscriptions table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS restock_subscriptions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      product_id BIGINT UNSIGNED NOT NULL,
      email VARCHAR(160) NOT NULL,
      status ENUM('pending', 'notified') NOT NULL DEFAULT 'pending',
      notified_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_restock_sub_prod_status (product_id, status),
      KEY idx_restock_sub_email (email),
      CONSTRAINT fk_restock_sub_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);

  marketingSchemaEnsured = true;
}

/**
 * Validate and canonicalize tier pricing rules (sorted ascending by minQty, deduplicated).
 */
export function normalizeTierPricingRules(raw: unknown): TierPricingRule[] {
  if (!raw) return [];
  if (!Array.isArray(raw)) {
    throw new MarketingError(400, 'INVALID_TIER_PRICING', '阶梯折扣规则格式无效');
  }
  if (raw.length > 6) {
    throw new MarketingError(400, 'TOO_MANY_TIER_RULES', '单个商品最多配置 6 档阶梯折扣');
  }

  const seenQty = new Set<number>();
  const normalized: TierPricingRule[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new MarketingError(400, 'INVALID_TIER_PRICING', '阶梯折扣规则条目无效');
    }
    const minQty = Number((item as Record<string, unknown>).minQty);
    const discountPercent = Number((item as Record<string, unknown>).discountPercent);

    if (!Number.isInteger(minQty) || minQty < 2 || minQty > 500) {
      throw new MarketingError(400, 'INVALID_TIER_PRICING', '阶梯起购数量须为 2 ~ 500 的整数');
    }
    if (!Number.isInteger(discountPercent) || discountPercent < 10 || discountPercent > 99) {
      throw new MarketingError(
        400,
        'INVALID_TIER_PRICING',
        '阶梯折扣比例须为 10 ~ 99 的整数（如 95 代表 95 折，90 代表 9 折）'
      );
    }
    if (seenQty.has(minQty)) {
      throw new MarketingError(400, 'DUPLICATE_TIER_QTY', `阶梯起购数量 ${minQty} 存在重复配置`);
    }
    seenQty.add(minQty);
    normalized.push({ minQty, discountPercent });
  }

  normalized.sort((a, b) => a.minQty - b.minQty);
  return normalized;
}

export function parseTierPricingJson(raw: unknown): TierPricingRule[] {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r): r is TierPricingRule =>
          Boolean(r) &&
          typeof r === 'object' &&
          Number.isInteger(Number((r as TierPricingRule).minQty)) &&
          Number((r as TierPricingRule).minQty) >= 2 &&
          Number.isInteger(Number((r as TierPricingRule).discountPercent)) &&
          Number((r as TierPricingRule).discountPercent) >= 10 &&
          Number((r as TierPricingRule).discountPercent) <= 99
      )
      .map((r) => ({ minQty: Number(r.minQty), discountPercent: Number(r.discountPercent) }))
      .sort((a, b) => a.minQty - b.minQty);
  } catch {
    return [];
  }
}

export interface CouponCandidate {
  code: string;
  name: string;
  discountType: CouponDiscountType;
  discountValue: number;
  minOrderCents: number;
  maxUses: number;
  usedCount: number;
  productId: number | null;
  status: 'active' | 'inactive';
  expiresAt: string | null;
}

/**
 * Pure integer-cent pricing calculator combining tier discounts + optional coupon discount.
 * Strictly guarantees minimum payable amount >= 1 cent (¥0.01) for Alipay compatibility.
 */
export function calculateOrderPricing(input: {
  unitPriceCents: number;
  quantity: number;
  productId: number;
  tierPricing?: TierPricingRule[];
  coupon?: CouponCandidate | null;
  nowMs?: number;
}): OrderPricingPreviewDTO {
  const originalAmountCents = Math.round(input.unitPriceCents) * Math.floor(input.quantity);
  const rules = (input.tierPricing ?? []).slice().sort((a, b) => a.minQty - b.minQty);

  let appliedTierRule: TierPricingRule | null = null;
  for (const r of rules) {
    if (input.quantity >= r.minQty) {
      appliedTierRule = r;
    }
  }

  let afterTierCents = originalAmountCents;
  let tierDiscountCents = 0;
  if (appliedTierRule) {
    afterTierCents = Math.max(1, Math.round((originalAmountCents * appliedTierRule.discountPercent) / 100));
    tierDiscountCents = Math.max(0, originalAmountCents - afterTierCents);
  }

  let couponDiscountCents = 0;
  let couponCode: string | null = null;
  let couponName: string | null = null;

  if (input.coupon) {
    const c = input.coupon;
    const now = input.nowMs ?? Date.now();
    if (c.status !== 'active') {
      throw new MarketingError(400, 'COUPON_INACTIVE', '该优惠码已停用');
    }
    if (c.expiresAt && new Date(c.expiresAt).getTime() <= now) {
      throw new MarketingError(400, 'COUPON_EXPIRED', '该优惠码已过期');
    }
    if (c.maxUses > 0 && c.usedCount >= c.maxUses) {
      throw new MarketingError(409, 'COUPON_EXHAUSTED', '该优惠码名额已被领完');
    }
    if (c.productId !== null && c.productId !== input.productId) {
      throw new MarketingError(400, 'COUPON_PRODUCT_MISMATCH', '该优惠码不适用于当前选中的商品');
    }
    if (afterTierCents < c.minOrderCents) {
      throw new MarketingError(
        400,
        'COUPON_MIN_ORDER_NOT_MET',
        `订单金额满 ¥${(c.minOrderCents / 100).toFixed(2)} 方可使用该优惠码`
      );
    }

    if (c.discountType === 'fixed') {
      couponDiscountCents = Math.max(0, Math.min(afterTierCents - 1, Math.round(c.discountValue)));
    } else {
      const afterCoupon = Math.max(1, Math.round((afterTierCents * c.discountValue) / 100));
      couponDiscountCents = Math.max(0, afterTierCents - afterCoupon);
    }
    couponCode = c.code;
    couponName = c.name || c.code;
  }

  const totalDiscountCents = tierDiscountCents + couponDiscountCents;
  const finalAmountCents = Math.max(1, originalAmountCents - totalDiscountCents);

  return {
    unitPriceCents: input.unitPriceCents,
    quantity: input.quantity,
    originalAmountCents,
    appliedTierRule,
    tierDiscountCents,
    couponCode,
    couponName,
    couponDiscountCents,
    totalDiscountCents,
    finalAmountCents,
  };
}

function mapCouponRow(r: RowDataPacket): CouponAdminDTO {
  return {
    id: Number(r.id),
    code: String(r.code),
    name: String(r.name ?? ''),
    discountType: r.discount_type === 'percent' ? 'percent' : 'fixed',
    discountValue: Number(r.discount_value),
    minOrderCents: Number(r.min_order_cents ?? 0),
    maxUses: Number(r.max_uses ?? 0),
    usedCount: Number(r.used_count ?? 0),
    productId: r.product_id !== null && r.product_id !== undefined ? Number(r.product_id) : null,
    productSkuCode: r.sku_code ? String(r.sku_code) : null,
    productName: r.product_name ? String(r.product_name) : null,
    status: r.status === 'inactive' ? 'inactive' : 'active',
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function previewOrderPricing(input: {
  productId: number;
  quantity: number;
  couponCode?: string;
}): Promise<OrderPricingPreviewDTO> {
  await ensureMarketingSchema();
  const [prodRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, price_cents, status, tier_pricing_json FROM products WHERE id = ? LIMIT 1`,
    [input.productId]
  );
  const prod = prodRows[0];
  if (!prod || prod.status !== 'active') {
    throw new MarketingError(404, 'PRODUCT_UNAVAILABLE', '所选商品不存在或已下架');
  }

  let coupon: CouponCandidate | null = null;
  const normalizedCode = input.couponCode?.trim().toUpperCase() || '';
  if (normalizedCode) {
    const [cRows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM coupons WHERE code = ? LIMIT 1`,
      [normalizedCode]
    );
    const cRow = cRows[0];
    if (!cRow) {
      throw new MarketingError(404, 'COUPON_NOT_FOUND', '优惠码不存在，请核对拼写');
    }
    coupon = mapCouponRow(cRow);
  }

  return calculateOrderPricing({
    unitPriceCents: Number(prod.price_cents),
    quantity: input.quantity,
    productId: Number(prod.id),
    tierPricing: parseTierPricingJson(prod.tier_pricing_json),
    coupon,
  });
}

/**
 * Lock, validate, and increment coupon usage inside an active order-creation InnoDB transaction.
 */
export async function reserveCouponInTx(
  conn: PoolConnection,
  input: {
    couponCode: string;
    productId: number;
    unitPriceCents: number;
    quantity: number;
    tierPricing: TierPricingRule[];
  }
): Promise<OrderPricingPreviewDTO> {
  const normalizedCode = input.couponCode.trim().toUpperCase();
  const [rows] = await conn.query<RowDataPacket[]>(
    'SELECT * FROM coupons WHERE code = ? LIMIT 1 FOR UPDATE',
    [normalizedCode]
  );
  const cRow = rows[0];
  if (!cRow) {
    throw new MarketingError(404, 'COUPON_NOT_FOUND', '优惠码不存在，请核对拼写');
  }

  const candidate = mapCouponRow(cRow);
  const pricing = calculateOrderPricing({
    unitPriceCents: input.unitPriceCents,
    quantity: input.quantity,
    productId: input.productId,
    tierPricing: input.tierPricing,
    coupon: candidate,
  });

  await conn.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?', [candidate.id]);
  return pricing;
}

/**
 * Restore coupon quota when a pending order is cancelled or expired.
 */
export async function releaseCouponInTx(
  conn: PoolConnection,
  couponCode: string | null | undefined
): Promise<void> {
  const clean = couponCode?.trim().toUpperCase();
  if (!clean) return;
  await conn.query(
    'UPDATE coupons SET used_count = GREATEST(0, used_count - 1) WHERE code = ?',
    [clean]
  );
}

export async function listAdminCoupons(): Promise<CouponAdminDTO[]> {
  await ensureMarketingSchema();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT c.*, p.sku_code, p.name AS product_name
     FROM coupons c
     LEFT JOIN products p ON p.id = c.product_id
     ORDER BY c.created_at DESC
     LIMIT 200`
  );
  return rows.map(mapCouponRow);
}

export async function createAdminCoupon(
  input: {
    code: string;
    name: string;
    discountType: CouponDiscountType;
    discountValue: number;
    minOrderCents: number;
    maxUses: number;
    productId?: number | null;
    status: 'active' | 'inactive';
    expiresAt?: string | null;
  },
  admin: AuthUser,
  ipAddress: string
): Promise<CouponAdminDTO> {
  await ensureMarketingSchema();
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
    throw new MarketingError(400, 'INVALID_COUPON_CODE', '优惠码须为 3~40 位字母、数字、下划线或短横线');
  }
  if (input.discountType === 'percent' && (input.discountValue < 10 || input.discountValue > 99)) {
    throw new MarketingError(400, 'INVALID_DISCOUNT_VALUE', '折扣比例须为 10 ~ 99（例如 90 代表 9 折）');
  }
  if (input.discountType === 'fixed' && input.discountValue < 1) {
    throw new MarketingError(400, 'INVALID_DISCOUNT_VALUE', '立减金额须至少为 0.01 元');
  }

  let expiresAtSql: Date | null = null;
  if (input.expiresAt && input.expiresAt.trim().length > 0) {
    const d = new Date(input.expiresAt);
    if (Number.isNaN(d.getTime())) {
      throw new MarketingError(400, 'INVALID_EXPIRES_AT', '过期时间格式无效');
    }
    expiresAtSql = d;
  }

  try {
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO coupons
        (code, name, discount_type, discount_value, min_order_cents, max_uses, product_id, status, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        input.name.trim() || code,
        input.discountType,
        input.discountValue,
        input.minOrderCents,
        input.maxUses,
        input.productId ?? null,
        input.status,
        expiresAtSql,
      ]
    );

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT c.*, p.sku_code, p.name AS product_name
       FROM coupons c
       LEFT JOIN products p ON p.id = c.product_id
       WHERE c.id = ? LIMIT 1`,
      [res.insertId]
    );
    const created = mapCouponRow(rows[0]);

    await recordAuditLog({
      actorId: admin.id,
      actorUsername: admin.username,
      actorRole: admin.role,
      action: 'COUPON_CREATED',
      targetType: 'coupon',
      targetId: created.code,
      detail: { ...input, code },
      ipAddress,
    });

    return created;
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'ER_DUP_ENTRY') {
      throw new MarketingError(409, 'COUPON_CODE_EXISTS', `优惠码 ${code} 已存在`);
    }
    throw err;
  }
}

export async function toggleAdminCouponStatus(
  id: number,
  status: 'active' | 'inactive',
  admin: AuthUser,
  ipAddress: string
): Promise<CouponAdminDTO> {
  await ensureMarketingSchema();
  const [res] = await pool.query<ResultSetHeader>(
    'UPDATE coupons SET status = ? WHERE id = ?',
    [status, id]
  );
  if (res.affectedRows === 0) {
    throw new MarketingError(404, 'COUPON_NOT_FOUND', '优惠码不存在');
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT c.*, p.sku_code, p.name AS product_name
     FROM coupons c
     LEFT JOIN products p ON p.id = c.product_id
     WHERE c.id = ? LIMIT 1`,
    [id]
  );
  const updated = mapCouponRow(rows[0]);
  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'COUPON_STATUS_UPDATED',
    targetType: 'coupon',
    targetId: updated.code,
    detail: { status },
    ipAddress,
  });
  return updated;
}

export async function deleteAdminCoupon(
  id: number,
  admin: AuthUser,
  ipAddress: string
): Promise<{ deletedCode: string }> {
  await ensureMarketingSchema();
  const [rows] = await pool.query<RowDataPacket[]>('SELECT code FROM coupons WHERE id = ? LIMIT 1', [
    id,
  ]);
  if (!rows[0]) {
    throw new MarketingError(404, 'COUPON_NOT_FOUND', '优惠码不存在');
  }
  const code = String(rows[0].code);
  await pool.query('DELETE FROM coupons WHERE id = ?', [id]);
  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'COUPON_DELETED',
    targetType: 'coupon',
    targetId: code,
    ipAddress,
  });
  return { deletedCode: code };
}

/**
 * Buyer subscribes to email notification when a sold-out SKU is restocked.
 */
export async function subscribeProductRestock(input: {
  productId: number;
  email: string;
  ipAddress: string;
}): Promise<{ ok: true; alreadySubscribed: boolean; message: string }> {
  await ensureMarketingSchema();
  const cleanEmail = assertAllowedVerificationEmail(input.email);

  const [prodRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, name, sku_code, stock_count, status FROM products WHERE id = ? LIMIT 1',
    [input.productId]
  );
  const prod = prodRows[0];
  if (!prod || prod.status !== 'active') {
    throw new MarketingError(404, 'PRODUCT_UNAVAILABLE', '商品不存在或已下架');
  }
  if (Number(prod.stock_count) > 0) {
    throw new MarketingError(409, 'PRODUCT_IN_STOCK', '该商品当前已有现货，可直接下单购买');
  }

  const [existing] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM restock_subscriptions
     WHERE product_id = ? AND email = ? AND status = 'pending'
     LIMIT 1`,
    [input.productId, cleanEmail]
  );
  if (existing.length > 0) {
    return {
      ok: true,
      alreadySubscribed: true,
      message: `您已登记过「${String(prod.name)}」的到货提醒，补货后将第一时间通知 ${cleanEmail}`,
    };
  }

  await pool.query(
    `INSERT INTO restock_subscriptions (product_id, email, status) VALUES (?, ?, 'pending')`,
    [input.productId, cleanEmail]
  );

  await recordAuditLog({
    actorUsername: cleanEmail,
    actorRole: 'guest',
    action: 'RESTOCK_SUBSCRIPTION_CREATED',
    targetType: 'product',
    targetId: String(prod.sku_code),
    detail: { email: cleanEmail, productId: input.productId },
    ipAddress: input.ipAddress,
  });

  return {
    ok: true,
    alreadySubscribed: false,
    message: `已登记到货提醒！「${String(prod.name)}」补货后将发送邮件通知 ${cleanEmail}`,
  };
}

export async function listAdminRestockSubscriptions(): Promise<RestockSubscriptionAdminDTO[]> {
  await ensureMarketingSchema();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT rs.*, p.sku_code, p.name AS product_name
     FROM restock_subscriptions rs
     INNER JOIN products p ON p.id = rs.product_id
     ORDER BY (rs.status = 'pending') DESC, rs.created_at DESC
     LIMIT 200`
  );
  return rows.map((r) => ({
    id: Number(r.id),
    productId: Number(r.product_id),
    skuCode: String(r.sku_code),
    productName: String(r.product_name),
    email: String(r.email),
    status: r.status === 'notified' ? 'notified' : 'pending',
    notifiedAt: r.notified_at ? new Date(r.notified_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
