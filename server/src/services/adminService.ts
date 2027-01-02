import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AuthUser,
  CardKeyAdminDTO,
  CardKeyStatus,
  DeliveredKeyItem,
  ExcelImportReport,
  ExcelRowIssue,
  OrderDTO,
  OrderEmailNotificationDTO,
  ProductDTO,
  ProductStatus,
  ProductType,
  TierPricingRule,
} from '../../../shared/types.js';
import { pool, withTransaction } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { sseHub } from '../realtime/sseHub.js';
import {
  decryptCardKey,
  encryptCardKey,
  generateBatchNo,
  hashCardKey,
  maskCardKey,
  sanitizeSpreadsheetCell,
} from '../security/crypto.js';
import {
  BLOOM_PRODUCT_ID,
  BLOOM_PRODUCT_SKU,
  CACHE_KEY_PRODUCT_SKU,
  ensureProductTypeSchema,
  refreshStockAndBroadcast,
  warmUpBloomFilter,
} from './catalogService.js';
import { recordAuditLog } from './authService.js';
import {
  dispatchOrderEmail,
  fetchOrderEmailNotification,
  fetchOrderEmailNotificationMap,
  scheduleProductStockoutEmailIfSoldOut,
} from './emailService.js';
import { fetchDeliveredKeys, mapOrderRow } from './orderService.js';
import {
  ensureMarketingSchema,
  MarketingError,
  normalizeTierPricingRules,
  parseTierPricingJson,
} from './marketingService.js';

function normalizeProductType(raw: unknown): 'card_key' | 'account' {
  return raw === 'account' ? 'account' : 'card_key';
}

const MAX_EXCEL_ROWS = 10_000;

export class AdminError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message);
  }
}

export async function getAdminOverview() {
  const [orderAgg] = await pool.query<RowDataPacket[]>(`
    SELECT
      COUNT(*) AS total_orders,
      SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_orders,
      SUM(CASE WHEN status = 'pending_payment' THEN 1 ELSE 0 END) AS pending_orders,
      COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_amount_cents ELSE 0 END), 0) AS total_revenue_cents,
      COALESCE(SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN total_amount_cents ELSE 0 END), 0) AS today_revenue_cents
    FROM orders
  `);

  const [keyAgg] = await pool.query<RowDataPacket[]>(`
    SELECT
      SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_keys,
      SUM(CASE WHEN status = 'locked' THEN 1 ELSE 0 END) AS locked_keys,
      SUM(CASE WHEN status = 'sold' THEN 1 ELSE 0 END) AS sold_keys,
      SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void_keys
    FROM card_keys
  `);

  const [prodAgg] = await pool.query<RowDataPacket[]>(`
    SELECT
      COUNT(*) AS total_skus,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_skus,
      SUM(CASE WHEN status = 'active' AND stock_count = 0 THEN 1 ELSE 0 END) AS out_of_stock_skus,
      SUM(CASE WHEN status = 'active' AND stock_count > 0 AND stock_count <= 5 THEN 1 ELSE 0 END) AS low_stock_skus
    FROM products
  `);

  const [userAgg] = await pool.query<RowDataPacket[]>(`
    SELECT COUNT(*) AS registered_users FROM users WHERE role = 'user'
  `);

  return {
    orders: {
      total: Number(orderAgg[0]?.total_orders ?? 0),
      delivered: Number(orderAgg[0]?.delivered_orders ?? 0),
      pending: Number(orderAgg[0]?.pending_orders ?? 0),
      totalRevenueCents: Number(orderAgg[0]?.total_revenue_cents ?? 0),
      todayRevenueCents: Number(orderAgg[0]?.today_revenue_cents ?? 0),
    },
    inventory: {
      availableKeys: Number(keyAgg[0]?.available_keys ?? 0),
      lockedKeys: Number(keyAgg[0]?.locked_keys ?? 0),
      soldKeys: Number(keyAgg[0]?.sold_keys ?? 0),
      voidKeys: Number(keyAgg[0]?.void_keys ?? 0),
      totalSkus: Number(prodAgg[0]?.total_skus ?? 0),
      activeSkus: Number(prodAgg[0]?.active_skus ?? 0),
      outOfStockSkus: Number(prodAgg[0]?.out_of_stock_skus ?? 0),
      lowStockSkus: Number(prodAgg[0]?.low_stock_skus ?? 0),
    },
    users: {
      registeredUsers: Number(userAgg[0]?.registered_users ?? 0),
    },
    realtime: {
      sseClients: sseHub.getClientCount(),
    },
    cacheMetrics: cacheGuard.getMetrics(),
  };
}

export async function listAdminOrders(params: {
  status?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  page?: number;
  pageSize?: number;
  limit?: number;
  offset?: number;
}) {
  await ensureMarketingSchema();
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.status && params.status !== 'all') {
    conditions.push('o.status = ?');
    values.push(params.status);
  }
  if (params.search && params.search.trim().length > 0) {
    const q = `%${params.search.trim()}%`;
    conditions.push(
      '(o.order_no LIKE ? OR o.contact_email LIKE ? OR o.buyer_username_snapshot LIKE ? OR o.sku_code_snapshot LIKE ? OR o.product_name_snapshot LIKE ?)'
    );
    values.push(q, q, q, q, q);
  }
  if (params.startDate && /^\d{4}-\d{2}-\d{2}$/.test(params.startDate.trim())) {
    conditions.push('o.created_at >= ?');
    values.push(`${params.startDate.trim()} 00:00:00`);
  }
  if (params.endDate && /^\d{4}-\d{2}-\d{2}$/.test(params.endDate.trim())) {
    conditions.push('o.created_at <= ?');
    values.push(`${params.endDate.trim()} 23:59:59`);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [countRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM orders o ${whereSql}`,
    values
  );
  const total = Number(countRows[0]?.cnt ?? 0);

  const pageSize = Math.min(Math.max(Math.floor(params.pageSize ?? params.limit ?? 10), 1), 200);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page =
    params.page !== undefined
      ? Math.min(Math.max(Math.floor(params.page), 1), totalPages)
      : Math.floor(Math.max(params.offset ?? 0, 0) / pageSize) + 1;
  const offset =
    params.page !== undefined ? (page - 1) * pageSize : Math.max(params.offset ?? 0, 0);

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT o.*,
            GROUP_CONCAT(ck.key_mask ORDER BY oi.id SEPARATOR ', ') AS delivered_masks
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN card_keys ck ON ck.id = oi.card_key_id
     ${whereSql}
     GROUP BY o.id
     ORDER BY o.created_at DESC
     LIMIT ? OFFSET ?`,
    [...values, pageSize, offset]
  );

  const emailMap = await fetchOrderEmailNotificationMap(rows.map((r) => Number(r.id)));

  return {
    total,
    page,
    pageSize,
    totalPages,
    items: rows.map((r) => {
      const orderId = Number(r.id);
      return {
        id: orderId,
        orderNo: String(r.order_no),
        userId: r.user_id !== null ? Number(r.user_id) : null,
        buyerUsername: r.buyer_username_snapshot ? String(r.buyer_username_snapshot) : '游客买家',
        contactEmail: String(r.contact_email),
        productId: Number(r.product_id),
        skuCode: String(r.sku_code_snapshot),
        productName: String(r.product_name_snapshot),
        unitPriceCents: Number(r.unit_price_cents),
        quantity: Number(r.quantity),
        originalAmountCents:
          r.original_amount_cents !== null && r.original_amount_cents !== undefined
            ? Number(r.original_amount_cents)
            : Number(r.unit_price_cents) * Number(r.quantity),
        discountCents: Number(r.discount_cents ?? 0),
        couponCode: r.coupon_code ? String(r.coupon_code) : null,
        totalAmountCents: Number(r.total_amount_cents),
        refundedAmountCents: Number(r.refunded_amount_cents ?? 0),
        status: String(r.status),
        paymentChannel: String(r.payment_channel),
        paymentTradeNo: r.payment_trade_no ? String(r.payment_trade_no) : null,
        clientIp: r.client_ip ? String(r.client_ip) : null,
        deliveredMasks: r.delivered_masks ? String(r.delivered_masks) : null,
        emailNotification: emailMap.get(orderId) ?? null,
        expiresAt: new Date(r.expires_at).toISOString(),
        paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null,
        deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
        createdAt: new Date(r.created_at).toISOString(),
      };
    }),
  };
}

export async function listAdminUsers() {
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT u.id, u.username, u.email, u.role, u.status, u.last_login_at, u.created_at,
           COUNT(o.id) AS order_count,
           COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.total_amount_cents ELSE 0 END), 0) AS total_spent_cents
    FROM users u
    LEFT JOIN orders o ON o.user_id = u.id
    GROUP BY u.id
    ORDER BY u.created_at DESC
    LIMIT 100
  `);

  return rows.map((r) => ({
    id: Number(r.id),
    username: String(r.username),
    email: r.email ? String(r.email) : null,
    role: String(r.role),
    status: String(r.status),
    orderCount: Number(r.order_count),
    totalSpentCents: Number(r.total_spent_cents),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export async function listAdminProducts(params?: {
  search?: string;
  status?: string;
  page?: number;
  pageSize?: number;
}): Promise<{
  products: Array<ProductDTO & { lockedCount: number; voidCount: number }>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();
  const conditions: string[] = [];
  const vals: unknown[] = [];

  if (params?.status && params.status !== 'all') {
    conditions.push('p.status = ?');
    vals.push(params.status);
  }
  if (params?.search && params.search.trim().length > 0) {
    const q = `%${params.search.trim()}%`;
    conditions.push('(p.sku_code LIKE ? OR p.name LIKE ? OR p.category LIKE ?)');
    vals.push(q, q, q);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [countRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM products p ${whereSql}`,
    vals
  );
  const total = Number(countRows[0]?.cnt ?? 0);

  const paginate = Boolean(params?.page !== undefined || params?.pageSize !== undefined);
  const pageSize = paginate ? Math.min(Math.max(Math.floor(params?.pageSize ?? 10), 1), 200) : Math.max(total, 1);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = paginate ? Math.min(Math.max(Math.floor(params?.page ?? 1), 1), totalPages) : 1;
  const offset = (page - 1) * pageSize;

  const limitSql = paginate ? 'LIMIT ? OFFSET ?' : '';
  const queryVals = paginate ? [...vals, pageSize, offset] : vals;

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT p.*,
            COALESCE(SUM(CASE WHEN ck.status = 'locked' THEN 1 ELSE 0 END), 0) AS locked_count,
            COALESCE(SUM(CASE WHEN ck.status = 'void' THEN 1 ELSE 0 END), 0) AS void_count
     FROM products p
     LEFT JOIN card_keys ck ON ck.product_id = p.id
     ${whereSql}
     GROUP BY p.id
     ORDER BY p.id DESC
     ${limitSql}`,
    queryVals
  );

  return {
    total,
    page,
    pageSize,
    totalPages,
    products: rows.map((r) => ({
      id: Number(r.id),
      skuCode: String(r.sku_code),
      name: String(r.name),
      category: String(r.category),
      description: String(r.description ?? ''),
      deliveryNote: String(r.delivery_note ?? ''),
      priceCents: Number(r.price_cents),
      currency: String(r.currency ?? 'CNY'),
      stockCount: Number(r.stock_count),
      soldCount: Number(r.sold_count),
      maxPerOrder: Number(r.max_per_order),
      status: r.status === 'inactive' ? 'inactive' : 'active',
      productType: normalizeProductType(r.product_type),
      tierPricing: parseTierPricingJson(r.tier_pricing_json),
      updatedAt: new Date(r.updated_at).toISOString(),
      lockedCount: Number(r.locked_count),
      voidCount: Number(r.void_count),
    })),
  };
}

function generateInitialSkuKey(skuCode: string): string {
  const prefix = skuCode.replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'KV';
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${seg()}-${seg()}-${seg()}`;
}

export async function createProduct(
  input: {
    skuCode: string;
    name: string;
    category: string;
    description: string;
    deliveryNote: string;
    priceCents: number;
    maxPerOrder: number;
    status: ProductStatus;
    productType?: 'card_key' | 'account';
    tierPricing?: TierPricingRule[];
    initialStockCount?: number;
    initialKeys?: string[];
  },
  admin: AuthUser,
  ip: string
): Promise<ProductDTO & { generatedKeyCount: number; batchNo: string | null }> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();
  let normalizedTierPricing: TierPricingRule[] = [];
  try {
    normalizedTierPricing = normalizeTierPricingRules(input.tierPricing ?? []);
  } catch (err) {
    if (err instanceof MarketingError) {
      throw new AdminError(err.statusCode, err.code, err.message);
    }
    throw err;
  }
  const skuCode = input.skuCode.trim().toUpperCase();
  const productType: 'card_key' | 'account' = input.productType === 'account' ? 'account' : 'card_key';
  const itemLabel = productType === 'account' ? '成品号账号密码' : '初始卡密';

  // Prepare initial credentials/keys either from manual input or (for card_key only) auto-generated
  const manualKeys = (input.initialKeys ?? []).map((k) => k.trim()).filter((k) => k.length > 0);
  const keysToInsert: Array<{ plain: string; hash: string }> = [];
  let keySource: 'manual' | 'auto' | 'none' = 'none';

  if (manualKeys.length > 0) {
    if (manualKeys.length > 5000) {
      throw new AdminError(
        400,
        'INITIAL_KEYS_LIMIT',
        `单次新建最多直接录入 5000 条${itemLabel}，更多请使用 Excel 批量上传`
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < manualKeys.length; i++) {
      const plain = manualKeys[i];
      if (plain.length < 4 || plain.length > 256 || /[\r\n\t\x00-\x1f]/.test(plain)) {
        throw new AdminError(
          400,
          'INVALID_INITIAL_KEY',
          `第 ${i + 1} 条${itemLabel}格式非法（长度需为 4~256 位且不含控制字符）`
        );
      }
      const hash = hashCardKey(plain);
      if (seen.has(hash)) {
        throw new AdminError(
          400,
          'DUPLICATE_INITIAL_KEY',
          `第 ${i + 1} 条${itemLabel}存在重复，请去重后重试`
        );
      }
      seen.add(hash);
      keysToInsert.push({ plain, hash });
    }
    keySource = 'manual';
  } else if (productType === 'card_key') {
    const requestedCount = Math.max(0, Math.floor(input.initialStockCount ?? 0));
    if (requestedCount > 5000) {
      throw new AdminError(
        400,
        'INITIAL_STOCK_LIMIT',
        '新建商品单次初始余额上限为 5000 张，更大批量请使用 Excel 上传'
      );
    }
    if (requestedCount > 0) {
      const seen = new Set<string>();
      while (keysToInsert.length < requestedCount) {
        const plain = generateInitialSkuKey(skuCode);
        const hash = hashCardKey(plain);
        if (!seen.has(hash)) {
          seen.add(hash);
          keysToInsert.push({ plain, hash });
        }
      }
      keySource = 'auto';
    }
  }

  const batchNo = keysToInsert.length > 0 ? `INIT-${generateBatchNo()}` : null;

  const created = await withTransaction(async (conn) => {
    const [existing] = await conn.query<RowDataPacket[]>(
      'SELECT id FROM products WHERE sku_code = ? LIMIT 1 FOR UPDATE',
      [skuCode]
    );
    if (existing.length > 0) {
      throw new AdminError(409, 'SKU_EXISTS', `商品编码 ${skuCode} 已存在`);
    }

    // Ensure none of the initial keys collide with existing keys in DB
    if (keysToInsert.length > 0) {
      const hashes = keysToInsert.map((k) => k.hash);
      for (let i = 0; i < hashes.length; i += 500) {
        const chunk = hashes.slice(i, i + 500);
        const [dupRows] = await conn.query<RowDataPacket[]>(
          'SELECT key_mask FROM card_keys WHERE key_hash IN (?) LIMIT 1',
          [chunk]
        );
        if (dupRows.length > 0) {
          throw new AdminError(
            409,
            'CARD_KEY_ALREADY_EXISTS',
            `录入的${itemLabel}中存在库内已登记的重复记录（${String(dupRows[0].key_mask)}）`
          );
        }
      }
    }

    const [res] = await conn.query<ResultSetHeader>(
      `INSERT INTO products
        (sku_code, name, category, description, delivery_note, price_cents, stock_count,
         max_per_order, status, product_type, tier_pricing_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        skuCode,
        input.name.trim(),
        input.category.trim(),
        input.description.trim(),
        input.deliveryNote.trim(),
        input.priceCents,
        keysToInsert.length,
        input.maxPerOrder,
        input.status,
        productType,
        normalizedTierPricing.length > 0 ? JSON.stringify(normalizedTierPricing) : null,
      ]
    );
    const productId = res.insertId;

    if (keysToInsert.length > 0) {
      const remark =
        productType === 'account'
          ? '新建成品号 SKU 手动录入账号密码'
          : keySource === 'manual'
            ? '新建 SKU 手动录入初始卡密'
            : '新建 SKU 按初始余额自动生成';
      for (let i = 0; i < keysToInsert.length; i += 500) {
        const chunk = keysToInsert.slice(i, i + 500);
        const values = chunk.map((k) => [
          productId,
          batchNo!,
          encryptCardKey(k.plain),
          k.hash,
          maskCardKey(k.plain),
          remark,
          'available',
        ]);
        await conn.query(
          `INSERT INTO card_keys
            (product_id, batch_no, key_code_encrypted, key_hash, key_mask, remark, status)
           VALUES ?`,
          [values]
        );
      }
    }

    const [rows] = await conn.query<RowDataPacket[]>('SELECT * FROM products WHERE id = ? LIMIT 1', [
      productId,
    ]);
    return rows[0];
  });

  const productId = Number(created.id);
  cacheGuard.registerValidKey(BLOOM_PRODUCT_ID(productId));
  cacheGuard.registerValidKey(BLOOM_PRODUCT_SKU(skuCode));

  await refreshStockAndBroadcast('product_created', [{ id: productId, skuCode }]);
  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'PRODUCT_CREATED',
    targetType: 'product',
    targetId: skuCode,
    detail: {
      priceCents: input.priceCents,
      status: input.status,
      initialStockCount: keysToInsert.length,
      keySource,
      batchNo,
    },
    ipAddress: ip,
  });

  return {
    id: productId,
    skuCode: String(created.sku_code),
    name: String(created.name),
    category: String(created.category),
    description: String(created.description ?? ''),
    deliveryNote: String(created.delivery_note ?? ''),
    priceCents: Number(created.price_cents),
    currency: String(created.currency ?? 'CNY'),
    stockCount: Number(created.stock_count),
    soldCount: Number(created.sold_count),
    maxPerOrder: Number(created.max_per_order),
    status: created.status === 'inactive' ? 'inactive' : 'active',
    productType: normalizeProductType(created.product_type),
    updatedAt: new Date(created.updated_at).toISOString(),
    generatedKeyCount: keysToInsert.length,
    batchNo,
  };
}

export interface ProductStockAdjustmentResult {
  previousStockCount: number;
  newStockCount: number;
  addedCount: number;
  batchNo: string | null;
}

export interface DuplicateInputKeyEntry {
  key: string;
  lines: number[];
}

export interface DuplicateDbKeyEntry {
  key: string;
  line: number;
  existingSkuCode: string | null;
  existingStatus: string;
}

export function analyzeManualKeyBatch(
  rawKeys: string[],
  itemLabel = '卡密'
): {
  entries: Array<{ plain: string; hash: string; line: number }>;
  duplicateInInput: DuplicateInputKeyEntry[];
} {
  const entries: Array<{ plain: string; hash: string; line: number }> = [];
  const byHash = new Map<string, { plain: string; lines: number[] }>();

  for (let i = 0; i < rawKeys.length; i++) {
    const plain = rawKeys[i].trim();
    if (!plain) continue;
    const lineNo = i + 1;
    if (plain.length < 4 || plain.length > 256 || /[\r\n\t\x00-\x1f]/.test(plain)) {
      throw new AdminError(
        400,
        'INVALID_APPEND_KEY',
        `第 ${lineNo} 条追加${itemLabel}格式非法（长度需为 4~256 位且不含控制字符）`
      );
    }
    const hash = hashCardKey(plain);
    const existing = byHash.get(hash);
    if (existing) {
      existing.lines.push(lineNo);
    } else {
      byHash.set(hash, { plain, lines: [lineNo] });
      entries.push({ plain, hash, line: lineNo });
    }
  }

  const duplicateInInput: DuplicateInputKeyEntry[] = [];
  for (const item of byHash.values()) {
    if (item.lines.length > 1) {
      duplicateInInput.push({ key: item.plain, lines: item.lines });
    }
  }

  return { entries, duplicateInInput };
}

export async function updateProduct(
  productId: number,
  patch: Partial<{
    skuCode: string;
    name: string;
    category: string;
    description: string;
    deliveryNote: string;
    priceCents: number;
    maxPerOrder: number;
    status: ProductStatus;
    productType: ProductType;
    tierPricing: TierPricingRule[];
    appendKeys: string[];
  }>,
  admin: AuthUser,
  ip: string
): Promise<{ product: ProductDTO; stockAdjustment?: ProductStockAdjustmentResult }> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();

  const rawAppendKeys = patch.appendKeys ?? [];
  const nonEmptyAppendCount = rawAppendKeys.filter((k) => k.trim().length > 0).length;
  if (nonEmptyAppendCount > 5000) {
    throw new AdminError(
      400,
      'APPEND_KEYS_LIMIT',
      '单次编辑最多直接追加 5000 条记录，更大批量请使用 Excel 批量上传'
    );
  }

  const { updatedRow, previousSkuCode, normalizedPatch, stockAdjustment } = await withTransaction(
    async (conn) => {
      const [existingRows] = await conn.query<RowDataPacket[]>(
        'SELECT * FROM products WHERE id = ? LIMIT 1 FOR UPDATE',
        [productId]
      );
      if (existingRows.length === 0) {
        throw new AdminError(404, 'PRODUCT_NOT_FOUND', '商品不存在');
      }

      const existing = existingRows[0];
      const oldSkuCode = String(existing.sku_code);
      const oldProductType = normalizeProductType(existing.product_type);
      const effectiveProductType =
        patch.productType !== undefined ? normalizeProductType(patch.productType) : oldProductType;
      const itemLabel = effectiveProductType === 'account' ? '成品号账号密码' : '卡密';

      const sets: string[] = [];
      const vals: unknown[] = [];
      const appliedPatch: Record<string, unknown> = {};

      if (patch.skuCode !== undefined) {
        const nextSkuCode = patch.skuCode.trim().toUpperCase();
        if (nextSkuCode !== oldSkuCode) {
          const [dupRows] = await conn.query<RowDataPacket[]>(
            'SELECT id FROM products WHERE sku_code = ? AND id <> ? LIMIT 1 FOR UPDATE',
            [nextSkuCode, productId]
          );
          if (dupRows.length > 0) {
            throw new AdminError(409, 'SKU_EXISTS', `商品编码 ${nextSkuCode} 已被其他商品使用`);
          }
          sets.push('sku_code = ?');
          vals.push(nextSkuCode);
          appliedPatch.previousSkuCode = oldSkuCode;
          appliedPatch.skuCode = nextSkuCode;
        }
      }
      if (patch.name !== undefined) {
        const nextName = patch.name.trim();
        sets.push('name = ?');
        vals.push(nextName);
        appliedPatch.name = nextName;
      }
      if (patch.category !== undefined) {
        const nextCategory = patch.category.trim();
        sets.push('category = ?');
        vals.push(nextCategory);
        appliedPatch.category = nextCategory;
      }
      if (patch.description !== undefined) {
        const nextDesc = patch.description.trim();
        sets.push('description = ?');
        vals.push(nextDesc);
        appliedPatch.description = nextDesc;
      }
      if (patch.deliveryNote !== undefined) {
        const nextNote = patch.deliveryNote.trim();
        sets.push('delivery_note = ?');
        vals.push(nextNote);
        appliedPatch.deliveryNote = nextNote;
      }
      if (patch.priceCents !== undefined) {
        sets.push('price_cents = ?');
        vals.push(patch.priceCents);
        appliedPatch.priceCents = patch.priceCents;
      }
      if (patch.maxPerOrder !== undefined) {
        sets.push('max_per_order = ?');
        vals.push(patch.maxPerOrder);
        appliedPatch.maxPerOrder = patch.maxPerOrder;
      }
      if (patch.status !== undefined) {
        sets.push('status = ?');
        vals.push(patch.status);
        appliedPatch.status = patch.status;
      }
      if (patch.productType !== undefined) {
        sets.push('product_type = ?');
        vals.push(effectiveProductType);
        appliedPatch.productType = effectiveProductType;
      }
      if (patch.tierPricing !== undefined) {
        let normalizedTiers: TierPricingRule[] = [];
        try {
          normalizedTiers = normalizeTierPricingRules(patch.tierPricing);
        } catch (err) {
          if (err instanceof MarketingError) {
            throw new AdminError(err.statusCode, err.code, err.message);
          }
          throw err;
        }
        sets.push('tier_pricing_json = ?');
        vals.push(normalizedTiers.length > 0 ? JSON.stringify(normalizedTiers) : null);
        appliedPatch.tierPricing = normalizedTiers;
      }

      // Stock can ONLY be increased via validated, deduplicated custom keys/credentials
      let adjustment: ProductStockAdjustmentResult | undefined;
      if (nonEmptyAppendCount > 0) {
        const { entries, duplicateInInput } = analyzeManualKeyBatch(rawAppendKeys, itemLabel);

        if (duplicateInInput.length > 0) {
          const preview = duplicateInInput
            .slice(0, 10)
            .map((d) => `${d.key}（第 ${d.lines.join('、')} 行）`)
            .join('；');
          const moreSuffix =
            duplicateInInput.length > 10 ? ` 等共 ${duplicateInInput.length} 项` : '';
          throw new AdminError(
            400,
            'DUPLICATE_APPEND_KEY',
            `追加的${itemLabel}存在重复，请去重后重试：${preview}${moreSuffix}`,
            {
              duplicateKeys: duplicateInInput.map((d) => d.key),
              duplicateInInput,
            }
          );
        }

        // Check ALL hashes against existing card_keys in DB so every colliding key is reported
        const dbMatchByHash = new Map<string, { skuCode: string | null; status: string }>();
        const hashes = entries.map((e) => e.hash);
        for (let i = 0; i < hashes.length; i += 500) {
          const chunk = hashes.slice(i, i + 500);
          const [dupRows] = await conn.query<RowDataPacket[]>(
            `SELECT ck.key_hash, ck.status, p.sku_code
             FROM card_keys ck
             LEFT JOIN products p ON p.id = ck.product_id
             WHERE ck.key_hash IN (?)`,
            [chunk]
          );
          for (const dr of dupRows) {
            dbMatchByHash.set(String(dr.key_hash), {
              skuCode: dr.sku_code ? String(dr.sku_code) : null,
              status: String(dr.status ?? ''),
            });
          }
        }

        const duplicateInDb: DuplicateDbKeyEntry[] = [];
        for (const entry of entries) {
          const hit = dbMatchByHash.get(entry.hash);
          if (hit) {
            duplicateInDb.push({
              key: entry.plain,
              line: entry.line,
              existingSkuCode: hit.skuCode,
              existingStatus: hit.status,
            });
          }
        }

        if (duplicateInDb.length > 0) {
          const preview = duplicateInDb
            .slice(0, 10)
            .map((d) =>
              d.existingSkuCode ? `${d.key}（库内 SKU ${d.existingSkuCode}）` : d.key
            )
            .join('；');
          const moreSuffix =
            duplicateInDb.length > 10 ? ` 等共 ${duplicateInDb.length} 条` : '';
          throw new AdminError(
            409,
            'CARD_KEY_ALREADY_EXISTS',
            `以下${itemLabel}已在库内存在，禁止重复入库：${preview}${moreSuffix}`,
            {
              duplicateKeys: duplicateInDb.map((d) => d.key),
              duplicateInDb,
            }
          );
        }

        const stockBatchNo = `EDIT-ADD-${generateBatchNo()}`;
        const remark =
          effectiveProductType === 'account'
            ? '编辑成品号 SKU 手动追加账号密码'
            : '编辑 SKU 手动追加卡密';
        for (let i = 0; i < entries.length; i += 500) {
          const chunk = entries.slice(i, i + 500);
          const values = chunk.map((k) => [
            productId,
            stockBatchNo,
            encryptCardKey(k.plain),
            k.hash,
            maskCardKey(k.plain),
            remark,
            'available',
          ]);
          await conn.query(
            `INSERT INTO card_keys
              (product_id, batch_no, key_code_encrypted, key_hash, key_mask, remark, status)
             VALUES ?`,
            [values]
          );
        }

        const [finalCountRows] = await conn.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS cnt FROM card_keys WHERE product_id = ? AND status = 'available'`,
          [productId]
        );
        const finalAvailable = Number(finalCountRows[0]?.cnt ?? 0);

        sets.push('stock_count = ?');
        vals.push(finalAvailable);
        adjustment = {
          previousStockCount: Number(existing.stock_count),
          newStockCount: finalAvailable,
          addedCount: entries.length,
          batchNo: stockBatchNo,
        };
        appliedPatch.previousStockCount = Number(existing.stock_count);
        appliedPatch.stockCount = finalAvailable;
        appliedPatch.stockAddedCount = entries.length;
        appliedPatch.stockBatchNo = stockBatchNo;
      }

      if (sets.length > 0) {
        vals.push(productId);
        await conn.query(
          `UPDATE products SET ${sets.join(', ')}, version = version + 1 WHERE id = ?`,
          vals
        );
      }

      const [updatedRows] = await conn.query<RowDataPacket[]>(
        'SELECT * FROM products WHERE id = ? LIMIT 1',
        [productId]
      );
      return {
        updatedRow: updatedRows[0],
        previousSkuCode: oldSkuCode,
        normalizedPatch: appliedPatch,
        stockAdjustment: adjustment,
      };
    }
  );

  const currentSkuCode = String(updatedRow.sku_code);
  if (previousSkuCode !== currentSkuCode) {
    await cacheGuard.invalidate(CACHE_KEY_PRODUCT_SKU(previousSkuCode));
  }
  await refreshStockAndBroadcast('product_updated', [{ id: productId, skuCode: currentSkuCode }]);
  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'PRODUCT_UPDATED',
    targetType: 'product',
    targetId: currentSkuCode,
    detail: normalizedPatch,
    ipAddress: ip,
  });

  const r = updatedRow;
  const product: ProductDTO = {
    id: Number(r.id),
    skuCode: String(r.sku_code),
    name: String(r.name),
    category: String(r.category),
    description: String(r.description ?? ''),
    deliveryNote: String(r.delivery_note ?? ''),
    priceCents: Number(r.price_cents),
    currency: String(r.currency ?? 'CNY'),
    stockCount: Number(r.stock_count),
    soldCount: Number(r.sold_count),
    maxPerOrder: Number(r.max_per_order),
    status: r.status === 'inactive' ? 'inactive' : 'active',
    productType: normalizeProductType(r.product_type),
    tierPricing: parseTierPricingJson(r.tier_pricing_json),
    updatedAt: new Date(r.updated_at).toISOString(),
  };

  return stockAdjustment ? { product, stockAdjustment } : { product };
}

/**
 * Batch-configure multiple SKUs at once (status, category, price, or maxPerOrder).
 */
export async function batchConfigureProducts(
  input: {
    productIds: number[];
    status?: ProductStatus;
    category?: string;
    priceCents?: number;
    maxPerOrder?: number;
  },
  admin: AuthUser,
  ip: string
): Promise<{ updatedCount: number }> {
  const sets: string[] = [];
  const vals: unknown[] = [];

  if (input.status !== undefined) {
    sets.push('status = ?');
    vals.push(input.status);
  }
  if (input.category !== undefined) {
    sets.push('category = ?');
    vals.push(input.category.trim());
  }
  if (input.priceCents !== undefined) {
    sets.push('price_cents = ?');
    vals.push(input.priceCents);
  }
  if (input.maxPerOrder !== undefined) {
    sets.push('max_per_order = ?');
    vals.push(input.maxPerOrder);
  }

  if (sets.length === 0) {
    throw new AdminError(400, 'EMPTY_BATCH_PATCH', '请至少选择一项要批量修改的字段');
  }

  const [targetRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, sku_code FROM products WHERE id IN (?)',
    [input.productIds]
  );

  const [res] = await pool.query<ResultSetHeader>(
    `UPDATE products SET ${sets.join(', ')}, version = version + 1 WHERE id IN (?)`,
    [...vals, input.productIds]
  );

  await refreshStockAndBroadcast(
    'products_batch_configured',
    targetRows.map((r) => ({ id: Number(r.id), skuCode: String(r.sku_code) }))
  );

  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'PRODUCTS_BATCH_CONFIGURED',
    targetType: 'product',
    targetId: input.productIds.join(','),
    detail: { updatedCount: res.affectedRows, ...input },
    ipAddress: ip,
  });

  return { updatedCount: res.affectedRows };
}

export interface ProtectedProductSkip {
  id: number;
  skuCode: string;
  name: string;
  orderCount: number;
  lockedKeyCount: number;
  soldKeyCount: number;
  reason: string;
}

export interface DeleteProductsResult {
  deletedCount: number;
  deletedProducts: Array<{
    id: number;
    skuCode: string;
    name: string;
    removedKeysCount: number;
  }>;
  removedKeysCount: number;
  skippedProtected: ProtectedProductSkip[];
}

export function buildProductDeleteProtectionReason(counts: {
  orderCount: number;
  lockedKeyCount: number;
  soldKeyCount: number;
}): string | null {
  const reasons: string[] = [];
  if (counts.orderCount > 0) {
    reasons.push(`存在 ${counts.orderCount} 笔关联历史订单`);
  }
  if (counts.lockedKeyCount > 0) {
    reasons.push(`有 ${counts.lockedKeyCount} 条待支付锁库中的库存`);
  }
  if (counts.soldKeyCount > 0) {
    reasons.push(`有 ${counts.soldKeyCount} 条已售出库存记录`);
  }
  if (reasons.length === 0) return null;
  return `${reasons.join('、')}，为保障财务与发货审计记录不可物理删除（建议改为「已下架」）`;
}

/**
 * Safely delete one or more SKUs inside an InnoDB transaction.
 * - Physically deletes unissued (`available`/`void`, `order_id IS NULL`) card_keys and the SKU row.
 * - Strictly protects SKUs with any historical `orders` or `locked`/`sold` card_keys from deletion.
 * - Invalidates catalog caches, purges deleted keys from the Bloom Filter, and broadcasts SSE update.
 */
export async function deleteProducts(
  productIds: number[],
  admin: AuthUser,
  ip: string,
  options?: { singleMode?: boolean }
): Promise<DeleteProductsResult> {
  const uniqueIds = Array.from(
    new Set(productIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) {
    throw new AdminError(400, 'INVALID_PRODUCT_IDS', '请至少选择 1 个有效的商品 SKU');
  }

  const singleMode = Boolean(options?.singleMode);

  const txResult = await withTransaction(async (conn) => {
    const [prodRows] = await conn.query<RowDataPacket[]>(
      'SELECT id, sku_code, name FROM products WHERE id IN (?) FOR UPDATE',
      [uniqueIds]
    );
    if (prodRows.length === 0) {
      throw new AdminError(404, 'PRODUCT_NOT_FOUND', '未找到要删除的商品规格（可能已被删除）');
    }

    const foundIds = prodRows.map((r) => Number(r.id));

    // Lock all card_keys belonging to these products to prevent concurrent checkout races
    const [keyRows] = await conn.query<RowDataPacket[]>(
      'SELECT product_id, status, order_id FROM card_keys WHERE product_id IN (?) FOR UPDATE',
      [foundIds]
    );

    const [orderRows] = await conn.query<RowDataPacket[]>(
      'SELECT product_id, COUNT(*) AS cnt FROM orders WHERE product_id IN (?) GROUP BY product_id',
      [foundIds]
    );

    const orderCountMap = new Map<number, number>();
    for (const r of orderRows) {
      orderCountMap.set(Number(r.product_id), Number(r.cnt ?? 0));
    }

    const lockedCountMap = new Map<number, number>();
    const soldCountMap = new Map<number, number>();
    const removableKeyCountMap = new Map<number, number>();

    for (const kr of keyRows) {
      const pid = Number(kr.product_id);
      const st = String(kr.status);
      const hasOrder = kr.order_id !== null && kr.order_id !== undefined;
      if (st === 'locked') {
        lockedCountMap.set(pid, (lockedCountMap.get(pid) ?? 0) + 1);
      } else if (st === 'sold' || hasOrder) {
        soldCountMap.set(pid, (soldCountMap.get(pid) ?? 0) + 1);
      } else {
        removableKeyCountMap.set(pid, (removableKeyCountMap.get(pid) ?? 0) + 1);
      }
    }

    const deletable: Array<{ id: number; skuCode: string; name: string; removedKeysCount: number }> =
      [];
    const skippedProtected: ProtectedProductSkip[] = [];

    for (const row of prodRows) {
      const id = Number(row.id);
      const skuCode = String(row.sku_code);
      const name = String(row.name);
      const orderCount = orderCountMap.get(id) ?? 0;
      const lockedKeyCount = lockedCountMap.get(id) ?? 0;
      const soldKeyCount = soldCountMap.get(id) ?? 0;

      const reason = buildProductDeleteProtectionReason({
        orderCount,
        lockedKeyCount,
        soldKeyCount,
      });

      if (reason) {
        skippedProtected.push({
          id,
          skuCode,
          name,
          orderCount,
          lockedKeyCount,
          soldKeyCount,
          reason,
        });
      } else {
        deletable.push({
          id,
          skuCode,
          name,
          removedKeysCount: removableKeyCountMap.get(id) ?? 0,
        });
      }
    }

    if (deletable.length === 0) {
      const first = skippedProtected[0];
      const message =
        singleMode && first
          ? `商品 ${first.skuCode}（${first.name}）${first.reason}`
          : `所选 ${skippedProtected.length} 个商品均受历史订单或受保护库存约束，无法直接删除（请改为「批量下架」）：${skippedProtected
              .slice(0, 5)
              .map((s) => s.skuCode)
              .join('、')}${skippedProtected.length > 5 ? ' 等' : ''}`;
      throw new AdminError(409, 'PRODUCT_DELETE_PROTECTED', message, {
        skippedProtected,
      });
    }

    const deletableIds = deletable.map((d) => d.id);

    const [keyDelRes] = await conn.query<ResultSetHeader>(
      `DELETE FROM card_keys
       WHERE product_id IN (?) AND status IN ('available', 'void') AND order_id IS NULL`,
      [deletableIds]
    );

    const [prodDelRes] = await conn.query<ResultSetHeader>(
      'DELETE FROM products WHERE id IN (?)',
      [deletableIds]
    );

    return {
      deletedCount: prodDelRes.affectedRows,
      deletedProducts: deletable,
      removedKeysCount: keyDelRes.affectedRows,
      skippedProtected,
    };
  });

  await refreshStockAndBroadcast(
    singleMode ? 'product_deleted' : 'products_batch_deleted',
    txResult.deletedProducts.map((p) => ({ id: p.id, skuCode: p.skuCode })),
    { skipBloomRegister: true }
  );
  await warmUpBloomFilter().catch(() => {});

  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: singleMode ? 'PRODUCT_DELETED' : 'PRODUCTS_BATCH_DELETED',
    targetType: 'product',
    targetId: txResult.deletedProducts.map((p) => p.skuCode).join(','),
    detail: {
      deletedCount: txResult.deletedCount,
      removedKeysCount: txResult.removedKeysCount,
      deletedProducts: txResult.deletedProducts,
      skippedProtected: txResult.skippedProtected,
    },
    ipAddress: ip,
  });

  return txResult;
}

/**
 * After-sales key reissue / replacement: atomically allocates fresh available keys from the same SKU,
 * attaches them to an existing paid/delivered order, decrements stock, triggers SSE + optional buyer email.
 */
export async function reissueOrderKeys(input: {
  orderNo: string;
  quantity: number;
  reason: string;
  resendEmail?: boolean;
  admin: AuthUser;
  ipAddress: string;
}): Promise<{
  order: OrderDTO;
  reissuedKeys: DeliveredKeyItem[];
  emailNotification: OrderEmailNotificationDTO | null;
  message: string;
}> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const qty = Math.floor(input.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
    throw new AdminError(400, 'INVALID_REISSUE_QTY', '单次售后补发数量须为 1 ~ 20');
  }
  const reason = input.reason.trim() || '管理员后台售后补发';

  const txResult = await withTransaction(async (conn) => {
    const [orderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_no = ? LIMIT 1 FOR UPDATE',
      [normalizedOrderNo]
    );
    const orderRow = orderRows[0];
    if (!orderRow) {
      throw new AdminError(404, 'ORDER_NOT_FOUND', '订单不存在');
    }

    const status = String(orderRow.status);
    if (status !== 'paid' && status !== 'delivered') {
      throw new AdminError(
        409,
        'ORDER_NOT_REISSUABLE',
        '仅「已支付待发卡」或「已支付·已自动发货」状态的订单支持售后补发'
      );
    }

    const orderId = Number(orderRow.id);
    const productId = Number(orderRow.product_id);

    const [prodRows] = await conn.query<RowDataPacket[]>(
      'SELECT id, sku_code, name, stock_count, product_type FROM products WHERE id = ? LIMIT 1 FOR UPDATE',
      [productId]
    );
    const prod = prodRows[0];
    if (!prod) {
      throw new AdminError(404, 'PRODUCT_NOT_FOUND', '关联商品 SKU 不存在，无法从库存池补发');
    }

    const unitLabel = prod.product_type === 'account' ? '个' : '张';

    const [freshKeys] = await conn.query<RowDataPacket[]>(
      `SELECT id, key_code_encrypted, key_mask, remark
       FROM card_keys
       WHERE product_id = ? AND status = 'available'
       ORDER BY id ASC
       LIMIT ?
       FOR UPDATE SKIP LOCKED`,
      [productId, qty]
    );
    if (freshKeys.length < qty) {
      throw new AdminError(
        409,
        'INSUFFICIENT_STOCK',
        `商品 ${String(prod.sku_code)} 当前可用库存仅剩 ${freshKeys.length} ${unitLabel}，不足以补发 ${qty} ${unitLabel}`
      );
    }

    const keyIds = freshKeys.map((k) => Number(k.id));
    await conn.query(
      `UPDATE card_keys
       SET status = 'sold',
           order_id = ?,
           locked_until = NULL,
           sold_at = NOW(),
           remark = CONCAT(CASE WHEN remark = '' THEN '' ELSE CONCAT(remark, ' | ') END, ?)
       WHERE id IN (?)`,
      [orderId, `售后补发: ${reason.slice(0, 80)}`, keyIds]
    );

    const itemValues = keyIds.map((kid) => [orderId, kid]);
    await conn.query('INSERT INTO order_items (order_id, card_key_id) VALUES ?', [itemValues]);

    await conn.query(
      `UPDATE products
       SET stock_count = GREATEST(0, stock_count - ?),
           sold_count = sold_count + ?,
           version = version + 1
       WHERE id = ?`,
      [keyIds.length, keyIds.length, productId]
    );

    await conn.query(
      `UPDATE orders
       SET status = 'delivered',
           delivered_at = COALESCE(delivered_at, NOW())
       WHERE id = ?`,
      [orderId]
    );

    const [updatedOrderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE id = ? LIMIT 1',
      [orderId]
    );
    const allDeliveredKeys = await fetchDeliveredKeys(conn, orderId);
    const nowIso = new Date().toISOString();
    const reissuedKeys: DeliveredKeyItem[] = freshKeys.map((k) => ({
      cardKeyId: Number(k.id),
      keyCode: decryptCardKey(String(k.key_code_encrypted)),
      keyMask: String(k.key_mask),
      remark: `售后补发: ${reason.slice(0, 80)}`,
      deliveredAt: nowIso,
    }));

    return {
      orderId,
      productId,
      skuCode: String(prod.sku_code),
      unitLabel,
      order: mapOrderRow(updatedOrderRows[0], allDeliveredKeys),
      reissuedKeys,
    };
  });

  await refreshStockAndBroadcast('admin_reissue', [
    { id: txResult.productId, skuCode: txResult.skuCode },
  ]);

  await scheduleProductStockoutEmailIfSoldOut({
    productId: txResult.productId,
    triggerReason: 'admin_reissue',
    triggerOrderNo: normalizedOrderNo,
  });

  let emailNotification: OrderEmailNotificationDTO | null = null;
  let emailNote = '';
  if (input.resendEmail !== false) {
    try {
      const emailRes = await dispatchOrderEmail({
        orderId: txResult.orderId,
        eventType: 'order_delivered',
        forceResend: true,
        actor: input.admin,
        ipAddress: input.ipAddress,
      });
      emailNotification = emailRes.notification;
      emailNote = emailRes.sent ? '，并已将最新卡密重发至买家邮箱' : `（邮件提示：${emailRes.message}）`;
    } catch (err) {
      emailNotification = await fetchOrderEmailNotification(txResult.orderId);
      emailNote = `（邮件重发失败：${err instanceof Error ? err.message : 'SMTP 异常'}）`;
    }
  } else {
    emailNotification = await fetchOrderEmailNotification(txResult.orderId);
  }

  await recordAuditLog({
    actorId: input.admin.id,
    actorUsername: input.admin.username,
    actorRole: input.admin.role,
    action: 'ORDER_KEYS_REISSUED',
    targetType: 'order',
    targetId: normalizedOrderNo,
    detail: {
      quantity: txResult.reissuedKeys.length,
      reason,
      reissuedMasks: txResult.reissuedKeys.map((k) => k.keyMask),
      resendEmail: input.resendEmail !== false,
    },
    ipAddress: input.ipAddress,
  });

  return {
    order: { ...txResult.order, emailNotification },
    reissuedKeys: txResult.reissuedKeys,
    emailNotification,
    message: `已为订单 ${normalizedOrderNo} 售后补发 ${txResult.reissuedKeys.length} ${txResult.unitLabel}新库存${emailNote}`,
  };
}

/**
 * Generate a 2-sheet Excel financial reconciliation workbook for admin orders (formula-injection safe).
 */
export async function exportAdminOrdersExcel(
  params: {
    status?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
  },
  admin: AuthUser,
  ipAddress: string
): Promise<{ buffer: Buffer; filename: string; rowCount: number }> {
  await ensureMarketingSchema();
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.status && params.status !== 'all') {
    conditions.push('o.status = ?');
    values.push(params.status);
  }
  if (params.search && params.search.trim().length > 0) {
    const q = `%${params.search.trim()}%`;
    conditions.push(
      '(o.order_no LIKE ? OR o.contact_email LIKE ? OR o.buyer_username_snapshot LIKE ? OR o.sku_code_snapshot LIKE ? OR o.product_name_snapshot LIKE ?)'
    );
    values.push(q, q, q, q, q);
  }
  if (params.startDate && /^\d{4}-\d{2}-\d{2}$/.test(params.startDate.trim())) {
    conditions.push('o.created_at >= ?');
    values.push(`${params.startDate.trim()} 00:00:00`);
  }
  if (params.endDate && /^\d{4}-\d{2}-\d{2}$/.test(params.endDate.trim())) {
    conditions.push('o.created_at <= ?');
    values.push(`${params.endDate.trim()} 23:59:59`);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT o.*,
            GROUP_CONCAT(ck.key_mask ORDER BY oi.id SEPARATOR ', ') AS delivered_masks
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN card_keys ck ON ck.id = oi.card_key_id
     ${whereSql}
     GROUP BY o.id
     ORDER BY o.created_at DESC
     LIMIT 10000`,
    values
  );

  const wb = new ExcelJS.Workbook();
  wb.creator = 'KEYVAULT Admin';
  wb.created = new Date();

  const detailSheet = wb.addWorksheet('订单财务明细');
  detailSheet.columns = [
    { header: '订单编号', key: 'orderNo', width: 24 },
    { header: '下单时间', key: 'createdAt', width: 20 },
    { header: '订单状态', key: 'status', width: 16 },
    { header: '买家账号', key: 'buyer', width: 16 },
    { header: '联系邮箱', key: 'email', width: 26 },
    { header: 'SKU 编码', key: 'sku', width: 20 },
    { header: '商品名称', key: 'productName', width: 28 },
    { header: '数量', key: 'quantity', width: 8 },
    { header: '原价(元)', key: 'originalYuan', width: 12 },
    { header: '优惠减免(元)', key: 'discountYuan', width: 13 },
    { header: '优惠码', key: 'couponCode', width: 14 },
    { header: '实付金额(元)', key: 'paidYuan', width: 13 },
    { header: '已退金额(元)', key: 'refundedYuan', width: 13 },
    { header: '净收金额(元)', key: 'netYuan', width: 13 },
    { header: '支付宝交易号', key: 'tradeNo', width: 30 },
    { header: '已发脱敏卡密', key: 'masks', width: 28 },
  ];
  detailSheet.getRow(1).font = { bold: true };

  let paidOrderCount = 0;
  let totalPaidCents = 0;
  let totalRefundedCents = 0;
  let totalDiscountCents = 0;

  const skuSummaryMap = new Map<
    string,
    { skuCode: string; name: string; paidOrders: number; paidQty: number; paidCents: number; refundedCents: number }
  >();

  for (const r of rows) {
    const status = String(r.status);
    const qty = Number(r.quantity);
    const totalCents = Number(r.total_amount_cents);
    const origCents =
      r.original_amount_cents !== null && r.original_amount_cents !== undefined
        ? Number(r.original_amount_cents)
        : Number(r.unit_price_cents) * qty;
    const discCents = Number(r.discount_cents ?? 0);
    const refCents = Number(r.refunded_amount_cents ?? 0);
    const isPaid = status === 'paid' || status === 'delivered' || status === 'refunded';
    const netCents = isPaid ? Math.max(0, totalCents - refCents) : 0;

    if (isPaid) {
      paidOrderCount += 1;
      totalPaidCents += totalCents;
      totalRefundedCents += refCents;
      totalDiscountCents += discCents;
      const sku = String(r.sku_code_snapshot);
      const prev = skuSummaryMap.get(sku) ?? {
        skuCode: sku,
        name: String(r.product_name_snapshot),
        paidOrders: 0,
        paidQty: 0,
        paidCents: 0,
        refundedCents: 0,
      };
      prev.paidOrders += 1;
      prev.paidQty += qty;
      prev.paidCents += totalCents;
      prev.refundedCents += refCents;
      skuSummaryMap.set(sku, prev);
    }

    detailSheet.addRow({
      orderNo: sanitizeSpreadsheetCell(String(r.order_no)),
      createdAt: new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 19),
      status,
      buyer: sanitizeSpreadsheetCell(r.buyer_username_snapshot ? String(r.buyer_username_snapshot) : '游客买家'),
      email: sanitizeSpreadsheetCell(String(r.contact_email)),
      sku: sanitizeSpreadsheetCell(String(r.sku_code_snapshot)),
      productName: sanitizeSpreadsheetCell(String(r.product_name_snapshot)),
      quantity: qty,
      originalYuan: Number((origCents / 100).toFixed(2)),
      discountYuan: Number((discCents / 100).toFixed(2)),
      couponCode: sanitizeSpreadsheetCell(r.coupon_code ? String(r.coupon_code) : ''),
      paidYuan: isPaid ? Number((totalCents / 100).toFixed(2)) : 0,
      refundedYuan: Number((refCents / 100).toFixed(2)),
      netYuan: Number((netCents / 100).toFixed(2)),
      tradeNo: sanitizeSpreadsheetCell(r.payment_trade_no ? String(r.payment_trade_no) : ''),
      masks: sanitizeSpreadsheetCell(r.delivered_masks ? String(r.delivered_masks) : ''),
    });
  }

  const summarySheet = wb.addWorksheet('营收与SKU汇总');
  summarySheet.columns = [
    { header: '指标 / SKU 编码', key: 'col1', width: 24 },
    { header: '数值 / 商品名称', key: 'col2', width: 32 },
    { header: '成交笔数', key: 'col3', width: 12 },
    { header: '成交数量', key: 'col4', width: 12 },
    { header: '实付总额(元)', key: 'col5', width: 15 },
    { header: '累计退款(元)', key: 'col6', width: 15 },
    { header: '净营收(元)', key: 'col7', width: 15 },
  ];
  summarySheet.getRow(1).font = { bold: true };
  summarySheet.addRow({ col1: '导出订单总行数', col2: rows.length });
  summarySheet.addRow({ col1: '已付款成交单数', col2: paidOrderCount });
  summarySheet.addRow({ col1: '实付总额(元)', col2: Number((totalPaidCents / 100).toFixed(2)) });
  summarySheet.addRow({ col1: '优惠减免总额(元)', col2: Number((totalDiscountCents / 100).toFixed(2)) });
  summarySheet.addRow({ col1: '累计退款总额(元)', col2: Number((totalRefundedCents / 100).toFixed(2)) });
  summarySheet.addRow({
    col1: '净营收总额(元)',
    col2: Number((Math.max(0, totalPaidCents - totalRefundedCents) / 100).toFixed(2)),
  });
  summarySheet.addRow({});
  const skuHeaderRow = summarySheet.addRow({
    col1: 'SKU 编码',
    col2: '商品名称',
    col3: '成交笔数',
    col4: '成交数量',
    col5: '实付总额(元)',
    col6: '累计退款(元)',
    col7: '净营收(元)',
  });
  skuHeaderRow.font = { bold: true };

  const sortedSkus = Array.from(skuSummaryMap.values()).sort(
    (a, b) => b.paidCents - b.refundedCents - (a.paidCents - a.refundedCents)
  );
  for (const s of sortedSkus) {
    summarySheet.addRow({
      col1: sanitizeSpreadsheetCell(s.skuCode),
      col2: sanitizeSpreadsheetCell(s.name),
      col3: s.paidOrders,
      col4: s.paidQty,
      col5: Number((s.paidCents / 100).toFixed(2)),
      col6: Number((s.refundedCents / 100).toFixed(2)),
      col7: Number((Math.max(0, s.paidCents - s.refundedCents) / 100).toFixed(2)),
    });
  }

  const arrBuf = await wb.xlsx.writeBuffer();
  const buffer = Buffer.from(arrBuf);
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `taotaoky-orders-${stamp}.xlsx`;

  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'ORDERS_EXPORTED',
    targetType: 'order',
    targetId: filename,
    detail: { rowCount: rows.length, ...params },
    ipAddress,
  });

  return { buffer, filename, rowCount: rows.length };
}

export async function listAdminCardKeys(params: {
  productId?: number;
  skuSearch?: string;
  status?: string;
  batchNo?: string;
  page?: number;
  pageSize?: number;
  limit?: number;
  offset?: number;
}): Promise<{
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  items: CardKeyAdminDTO[];
}> {
  const conditions: string[] = [];
  const vals: unknown[] = [];

  if (params.productId) {
    conditions.push('ck.product_id = ?');
    vals.push(params.productId);
  }
  if (params.skuSearch && params.skuSearch.trim().length > 0) {
    const q = `%${params.skuSearch.trim()}%`;
    conditions.push('(p.sku_code LIKE ? OR p.name LIKE ? OR ck.batch_no LIKE ?)');
    vals.push(q, q, q);
  }
  if (params.status && params.status !== 'all') {
    conditions.push('ck.status = ?');
    vals.push(params.status);
  }
  if (params.batchNo && params.batchNo.trim().length > 0) {
    conditions.push('ck.batch_no = ?');
    vals.push(params.batchNo.trim());
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [countRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt
     FROM card_keys ck
     INNER JOIN products p ON p.id = ck.product_id
     ${whereSql}`,
    vals
  );
  const total = Number(countRows[0]?.cnt ?? 0);

  const pageSize = Math.min(Math.max(Math.floor(params.pageSize ?? params.limit ?? 20), 1), 200);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page =
    params.page !== undefined
      ? Math.min(Math.max(Math.floor(params.page), 1), totalPages)
      : Math.floor(Math.max(params.offset ?? 0, 0) / pageSize) + 1;
  const offset =
    params.page !== undefined ? (page - 1) * pageSize : Math.max(params.offset ?? 0, 0);

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ck.id, ck.product_id, p.sku_code, p.name AS product_name,
            ck.batch_no, ck.key_mask, ck.remark, ck.status,
            ck.order_id, o.order_no, ck.locked_until, ck.sold_at, ck.created_at
     FROM card_keys ck
     INNER JOIN products p ON p.id = ck.product_id
     LEFT JOIN orders o ON o.id = ck.order_id
     ${whereSql}
     ORDER BY ck.id DESC
     LIMIT ? OFFSET ?`,
    [...vals, pageSize, offset]
  );

  return {
    total,
    page,
    pageSize,
    totalPages,
    items: rows.map((r) => ({
      id: Number(r.id),
      productId: Number(r.product_id),
      skuCode: String(r.sku_code),
      productName: String(r.product_name),
      batchNo: String(r.batch_no),
      keyMask: String(r.key_mask),
      remark: String(r.remark ?? ''),
      status: r.status as CardKeyStatus,
      orderId: r.order_id !== null ? Number(r.order_id) : null,
      orderNo: r.order_no ? String(r.order_no) : null,
      lockedUntil: r.locked_until ? new Date(r.locked_until).toISOString() : null,
      soldAt: r.sold_at ? new Date(r.sold_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function revealCardKeyPlaintext(
  cardKeyId: number,
  admin: AuthUser,
  ip: string
): Promise<{ id: number; keyCode: string; keyMask: string }> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, key_code_encrypted, key_mask FROM card_keys WHERE id = ? LIMIT 1',
    [cardKeyId]
  );
  if (rows.length === 0) {
    throw new AdminError(404, 'CARD_KEY_NOT_FOUND', '卡密记录不存在');
  }

  const keyCode = decryptCardKey(String(rows[0].key_code_encrypted));
  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'CARD_KEY_PLAINTEXT_REVEALED',
    targetType: 'card_key',
    targetId: String(cardKeyId),
    detail: { keyMask: String(rows[0].key_mask) },
    ipAddress: ip,
  });

  return {
    id: Number(rows[0].id),
    keyCode,
    keyMask: String(rows[0].key_mask),
  };
}

/**
 * Safely void only `available` card keys — strictly refuses to touch `locked` or `sold` keys.
 */
export async function voidAvailableCardKeys(
  cardKeyIds: number[],
  admin: AuthUser,
  ip: string
): Promise<{ voidedCount: number; skippedProtectedCount: number }> {
  const result = await withTransaction(async (conn) => {
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT ck.id, ck.product_id, ck.status, p.sku_code
       FROM card_keys ck
       INNER JOIN products p ON p.id = ck.product_id
       WHERE ck.id IN (?)
       FOR UPDATE`,
      [cardKeyIds]
    );

    const availableRows = rows.filter((r) => r.status === 'available');
    const skippedProtectedCount = rows.length - availableRows.length;

    if (availableRows.length === 0) {
      return { voidedCount: 0, skippedProtectedCount, affected: [] as Array<{ id: number; skuCode: string }> };
    }

    const availableIds = availableRows.map((r) => Number(r.id));
    await conn.query(`UPDATE card_keys SET status = 'void' WHERE id IN (?) AND status = 'available'`, [
      availableIds,
    ]);

    const perProduct = new Map<number, { count: number; skuCode: string }>();
    for (const r of availableRows) {
      const pid = Number(r.product_id);
      const cur = perProduct.get(pid) ?? { count: 0, skuCode: String(r.sku_code) };
      cur.count += 1;
      perProduct.set(pid, cur);
    }

    const affected: Array<{ id: number; skuCode: string }> = [];
    for (const [pid, info] of perProduct.entries()) {
      await conn.query(
        'UPDATE products SET stock_count = GREATEST(0, stock_count - ?), version = version + 1 WHERE id = ?',
        [info.count, pid]
      );
      affected.push({ id: pid, skuCode: info.skuCode });
    }

    return {
      voidedCount: availableIds.length,
      skippedProtectedCount,
      affected,
    };
  });

  if (result.voidedCount > 0) {
    await refreshStockAndBroadcast('card_keys_voided', result.affected);
    for (const affectedProd of result.affected) {
      void scheduleProductStockoutEmailIfSoldOut({
        productId: affectedProd.id,
        triggerReason: 'card_keys_voided',
      });
    }
    await recordAuditLog({
      actorId: admin.id,
      actorUsername: admin.username,
      actorRole: admin.role,
      action: 'CARD_KEYS_VOIDED',
      targetType: 'card_key',
      targetId: cardKeyIds.slice(0, 20).join(','),
      detail: {
        voidedCount: result.voidedCount,
        skippedProtectedCount: result.skippedProtectedCount,
      },
      ipAddress: ip,
    });
  }

  return {
    voidedCount: result.voidedCount,
    skippedProtectedCount: result.skippedProtectedCount,
  };
}

/**
 * Generate a downloadable Excel (.xlsx) template for batch card-key & SKU configuration.
 */
export async function buildExcelTemplateBuffer(
  mode: 'single_sku' | 'multi_sku_upsert'
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'KEYVAULT Admin';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(mode === 'single_sku' ? '单商品卡密导入' : '多商品配置与卡密导入');

  if (mode === 'single_sku') {
    sheet.columns = [
      { header: 'card_key', key: 'card_key', width: 32 },
      { header: 'remark', key: 'remark', width: 28 },
    ];
    sheet.addRow({ card_key: 'DEMO-8A2F-91BC-4401', remark: '2026Q4 补货批次' });
    sheet.addRow({ card_key: 'DEMO-8A2F-91BC-4402', remark: '2026Q4 补货批次' });
  } else {
    sheet.columns = [
      { header: 'sku_code', key: 'sku_code', width: 20 },
      { header: 'product_name', key: 'product_name', width: 32 },
      { header: 'category', key: 'category', width: 16 },
      { header: 'price_yuan', key: 'price_yuan', width: 14 },
      { header: 'max_per_order', key: 'max_per_order', width: 14 },
      { header: 'card_key', key: 'card_key', width: 30 },
      { header: 'remark', key: 'remark', width: 22 },
    ];
    sheet.addRow({
      sku_code: 'DESIGN-PRO-90D',
      product_name: 'StudioKit 专业设计套件 90 天授权码',
      category: '软件授权',
      price_yuan: 129.0,
      max_per_order: 5,
      card_key: 'SK90-7F12-AA89-0011',
      remark: 'Excel 批量补货',
    });
    sheet.addRow({
      sku_code: 'VIP-GPU-7D',
      product_name: 'GPU 独占算力体验 7 天周卡',
      category: '算力与云服务',
      price_yuan: 29.9,
      max_per_order: 5,
      card_key: 'GPU7-3C90-BB21-9012',
      remark: '新商品自动建档并入库',
    });
  }

  // Style header row cleanly
  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FF191919' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE4E1DC' },
  };

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

interface ParsedExcelRow {
  rowNumber: number;
  skuCode?: string;
  productName?: string;
  category?: string;
  priceCents?: number;
  maxPerOrder?: number;
  cardKey: string;
  keyHash: string;
  remark: string;
}

function normalizeHeader(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[\s\-()（）/]/g, '');
  if (['skucode', 'sku', '商品编码', '编码', '货号'].includes(s)) return 'sku_code';
  if (['productname', 'name', '商品名称', '名称', '卡密名称'].includes(s)) return 'product_name';
  if (['category', '分类', '类目'].includes(s)) return 'category';
  if (['priceyuan', 'price', '单价', '单价元', '价格', '价格元'].includes(s)) return 'price_yuan';
  if (['maxperorder', '限购', '单笔限购'].includes(s)) return 'max_per_order';
  if (['cardkey', 'key', 'code', '卡密', '卡密明文', '卡号卡密', '兑换码'].includes(s)) return 'card_key';
  if (['remark', 'note', '备注', '批次备注'].includes(s)) return 'remark';
  return s;
}

function cellToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val).trim();
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined && val.result !== null) {
      return String(val.result).trim();
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((t) => t.text).join('').trim();
    }
  }
  return String(val).trim();
}

/**
 * Parse uploaded Excel (.xlsx) or CSV buffer, validate every row, check both in-file and
 * in-DB duplicates, and optionally perform a dry-run preview or transactional batch commit.
 */
export async function importExcelCardKeys(input: {
  fileBuffer: Buffer;
  filename: string;
  mode: 'single_sku' | 'multi_sku_upsert';
  targetProductId?: number;
  dryRun: boolean;
  admin: AuthUser;
  ip: string;
}): Promise<ExcelImportReport> {
  const lowerName = input.filename.toLowerCase();
  if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.csv')) {
    throw new AdminError(
      400,
      'UNSUPPORTED_FILE_TYPE',
      '仅支持 .xlsx 或 .csv 文件格式（请先下载标准模板）'
    );
  }

  // Validate target product if single_sku mode
  let singleTargetProduct: { id: number; skuCode: string; name: string; stockCount: number } | null = null;
  if (input.mode === 'single_sku') {
    if (!input.targetProductId) {
      throw new AdminError(400, 'TARGET_PRODUCT_REQUIRED', '单商品导入模式必须指定目标商品 SKU');
    }
    const [pRows] = await pool.query<RowDataPacket[]>(
      'SELECT id, sku_code, name, stock_count FROM products WHERE id = ? LIMIT 1',
      [input.targetProductId]
    );
    if (pRows.length === 0) {
      throw new AdminError(404, 'TARGET_PRODUCT_NOT_FOUND', '指定的目标商品不存在');
    }
    singleTargetProduct = {
      id: Number(pRows[0].id),
      skuCode: String(pRows[0].sku_code),
      name: String(pRows[0].name),
      stockCount: Number(pRows[0].stock_count),
    };
  }

  const workbook = new ExcelJS.Workbook();
  try {
    if (lowerName.endsWith('.csv')) {
      const stream = Readable.from([input.fileBuffer]);
      await workbook.csv.read(stream);
    } else {
      await workbook.xlsx.load(input.fileBuffer as unknown as ArrayBuffer);
    }
  } catch {
    throw new AdminError(400, 'EXCEL_PARSE_FAILED', 'Excel 文件解析失败，请确认文件未损坏或加密');
  }

  const worksheet = workbook.worksheets[0];
  if (!worksheet || worksheet.rowCount < 2) {
    throw new AdminError(400, 'EXCEL_EMPTY', 'Excel 表格为空或缺少数据行（第 1 行应为表头）');
  }

  const totalDataRows = worksheet.rowCount - 1;
  if (totalDataRows > MAX_EXCEL_ROWS) {
    throw new AdminError(
      400,
      'EXCEL_ROW_LIMIT_EXCEEDED',
      `单次上传最多支持 ${MAX_EXCEL_ROWS} 行，当前文件包含 ${totalDataRows} 行`
    );
  }

  // Map header columns
  const headerMap = new Map<number, string>();
  const headerRow = worksheet.getRow(1);
  headerRow.eachCell((cell, colNumber) => {
    const normalized = normalizeHeader(cellToString(cell.value));
    if (normalized) headerMap.set(colNumber, normalized);
  });

  const hasCardKeyCol = Array.from(headerMap.values()).includes('card_key');
  if (!hasCardKeyCol) {
    throw new AdminError(
      400,
      'MISSING_CARD_KEY_COLUMN',
      '未检测到卡密列，请确认表头包含 card_key（或“卡密”）'
    );
  }

  if (input.mode === 'multi_sku_upsert' && !Array.from(headerMap.values()).includes('sku_code')) {
    throw new AdminError(
      400,
      'MISSING_SKU_COLUMN',
      '多商品批量导入模式必须包含 sku_code（或“商品编码”）列'
    );
  }

  // Load existing products for validation
  const [existingProductRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, sku_code, name, stock_count FROM products'
  );
  const skuToProduct = new Map<
    string,
    { id: number; skuCode: string; name: string; stockCount: number }
  >();
  for (const r of existingProductRows) {
    skuToProduct.set(String(r.sku_code).toUpperCase(), {
      id: Number(r.id),
      skuCode: String(r.sku_code).toUpperCase(),
      name: String(r.name),
      stockCount: Number(r.stock_count),
    });
  }

  const parsedCandidates: ParsedExcelRow[] = [];
  const seenFileHashes = new Set<string>();
  const issues: ExcelRowIssue[] = [];
  let totalRows = 0;
  let duplicateInFile = 0;
  let invalidRows = 0;

  for (let rowNum = 2; rowNum <= worksheet.rowCount; rowNum++) {
    const row = worksheet.getRow(rowNum);
    const record: Record<string, string> = {};
    let hasAnyValue = false;

    headerMap.forEach((field, colNum) => {
      const val = cellToString(row.getCell(colNum).value);
      if (val.length > 0) hasAnyValue = true;
      record[field] = val;
    });

    if (!hasAnyValue) continue; // skip blank trailing lines
    totalRows += 1;

    const cardKey = record.card_key ?? '';
    const remark = (record.remark ?? '').slice(0, 200);

    if (cardKey.length < 4 || cardKey.length > 256 || /[\r\n\t\x00-\x1f]/.test(cardKey)) {
      invalidRows += 1;
      if (issues.length < 100) {
        issues.push({
          rowNumber: rowNum,
          reason: '卡密长度须为 4~128 位且不能包含换行或控制字符',
          rawPreview: sanitizeSpreadsheetCell(cardKey.slice(0, 24) || '(空)'),
        });
      }
      continue;
    }

    const keyHash = hashCardKey(cardKey);
    if (seenFileHashes.has(keyHash)) {
      duplicateInFile += 1;
      if (issues.length < 100) {
        issues.push({
          rowNumber: rowNum,
          reason: '文件内存在重复卡密（已跳过）',
          rawPreview: maskCardKey(cardKey),
        });
      }
      continue;
    }

    if (input.mode === 'single_sku') {
      seenFileHashes.add(keyHash);
      parsedCandidates.push({
        rowNumber: rowNum,
        skuCode: singleTargetProduct!.skuCode,
        productName: singleTargetProduct!.name,
        cardKey,
        keyHash,
        remark,
      });
      continue;
    }

    // multi_sku_upsert validation
    const skuCode = (record.sku_code ?? '').toUpperCase();
    if (!/^[A-Z0-9_-]{2,64}$/.test(skuCode)) {
      invalidRows += 1;
      if (issues.length < 100) {
        issues.push({
          rowNumber: rowNum,
          reason: '商品编码 sku_code 格式非法（仅限字母/数字/下划线/短横线）',
          rawPreview: sanitizeSpreadsheetCell(skuCode || '(空)'),
        });
      }
      continue;
    }

    const existingSku = skuToProduct.get(skuCode);
    const productName = record.product_name || existingSku?.name || '';
    const category = record.category || '通用凭证';
    let priceCents: number | undefined;
    if (record.price_yuan && record.price_yuan.length > 0) {
      const parsedYuan = Number(record.price_yuan);
      if (!Number.isFinite(parsedYuan) || parsedYuan <= 0 || parsedYuan > 100000) {
        invalidRows += 1;
        if (issues.length < 100) {
          issues.push({
            rowNumber: rowNum,
            reason: '单价 price_yuan 须为大于 0 的有效金额',
            rawPreview: sanitizeSpreadsheetCell(record.price_yuan),
          });
        }
        continue;
      }
      priceCents = Math.round(parsedYuan * 100);
    }

    let maxPerOrder: number | undefined;
    if (record.max_per_order && record.max_per_order.length > 0) {
      const parsedMax = Number(record.max_per_order);
      if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 500) {
        invalidRows += 1;
        if (issues.length < 100) {
          issues.push({
            rowNumber: rowNum,
            reason: '单笔限购 max_per_order 须为 1~500 的整数',
            rawPreview: sanitizeSpreadsheetCell(record.max_per_order),
          });
        }
        continue;
      }
      maxPerOrder = parsedMax;
    }

    if (!existingSku && (!productName || priceCents === undefined)) {
      invalidRows += 1;
      if (issues.length < 100) {
        issues.push({
          rowNumber: rowNum,
          reason: `新商品编码 ${skuCode} 首次建档必须填写 product_name 与 price_yuan`,
          rawPreview: skuCode,
        });
      }
      continue;
    }

    seenFileHashes.add(keyHash);
    parsedCandidates.push({
      rowNumber: rowNum,
      skuCode,
      productName,
      category,
      priceCents,
      maxPerOrder,
      cardKey,
      keyHash,
      remark,
    });
  }

  // Check database duplicates in chunks of 500
  const existingDbHashes = new Set<string>();
  const allCandidateHashes = parsedCandidates.map((c) => c.keyHash);
  for (let i = 0; i < allCandidateHashes.length; i += 500) {
    const chunk = allCandidateHashes.slice(i, i + 500);
    if (chunk.length === 0) continue;
    const [dupRows] = await pool.query<RowDataPacket[]>(
      'SELECT key_hash FROM card_keys WHERE key_hash IN (?)',
      [chunk]
    );
    for (const r of dupRows) {
      existingDbHashes.add(String(r.key_hash));
    }
  }

  const readyRows: ParsedExcelRow[] = [];
  let duplicateInDb = 0;
  for (const cand of parsedCandidates) {
    if (existingDbHashes.has(cand.keyHash)) {
      duplicateInDb += 1;
      if (issues.length < 100) {
        issues.push({
          rowNumber: cand.rowNumber,
          reason: '数据库中已存在相同卡密（已跳过防重复）',
          rawPreview: maskCardKey(cand.cardKey),
        });
      }
      continue;
    }
    readyRows.push(cand);
  }

  // Summarize affected SKUs
  const skuCountMap = new Map<string, { productName: string; addedCount: number; currentStock: number }>();
  for (const r of readyRows) {
    const sku = r.skuCode!;
    const existing = skuToProduct.get(sku);
    const cur = skuCountMap.get(sku) ?? {
      productName: r.productName || existing?.name || sku,
      addedCount: 0,
      currentStock: existing?.stockCount ?? 0,
    };
    cur.addedCount += 1;
    skuCountMap.set(sku, cur);
  }

  if (input.dryRun) {
    return {
      dryRun: true,
      batchNo: null,
      mode: input.mode,
      totalRows,
      validRows: readyRows.length,
      insertedRows: 0,
      duplicateInFile,
      duplicateInDb,
      invalidRows,
      affectedSkus: Array.from(skuCountMap.entries()).map(([skuCode, info]) => ({
        skuCode,
        productName: info.productName,
        addedCount: info.addedCount,
        newStockCount: info.currentStock + info.addedCount,
      })),
      issues,
    };
  }

  // Transactional commit
  const batchNo = generateBatchNo();
  const committed = await withTransaction(async (conn) => {
    const resolvedProductMap = new Map<string, { id: number; skuCode: string; name: string }>();

    if (input.mode === 'single_sku') {
      resolvedProductMap.set(singleTargetProduct!.skuCode, {
        id: singleTargetProduct!.id,
        skuCode: singleTargetProduct!.skuCode,
        name: singleTargetProduct!.name,
      });
    } else {
      // Upsert every SKU referenced by valid rows
      const skuMeta = new Map<string, ParsedExcelRow>();
      for (const row of readyRows) {
        if (!skuMeta.has(row.skuCode!)) skuMeta.set(row.skuCode!, row);
      }

      for (const [skuCode, sample] of skuMeta.entries()) {
        const [pRows] = await conn.query<RowDataPacket[]>(
          'SELECT id, name FROM products WHERE sku_code = ? LIMIT 1 FOR UPDATE',
          [skuCode]
        );
        if (pRows.length > 0) {
          const pid = Number(pRows[0].id);
          // Apply batch metadata updates if provided in Excel
          const sets: string[] = [];
          const vals: unknown[] = [];
          if (sample.productName && sample.productName !== String(pRows[0].name)) {
            sets.push('name = ?');
            vals.push(sample.productName);
          }
          if (sample.priceCents !== undefined) {
            sets.push('price_cents = ?');
            vals.push(sample.priceCents);
          }
          if (sample.maxPerOrder !== undefined) {
            sets.push('max_per_order = ?');
            vals.push(sample.maxPerOrder);
          }
          if (sets.length > 0) {
            vals.push(pid);
            await conn.query(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`, vals);
          }
          resolvedProductMap.set(skuCode, {
            id: pid,
            skuCode,
            name: sample.productName || String(pRows[0].name),
          });
        } else {
          const [ins] = await conn.query<ResultSetHeader>(
            `INSERT INTO products
              (sku_code, name, category, description, price_cents, stock_count, max_per_order, status)
             VALUES (?, ?, ?, ?, ?, 0, ?, 'active')`,
            [
              skuCode,
              sample.productName || skuCode,
              sample.category || '通用凭证',
              '由管理员通过 Excel 批量导入创建',
              sample.priceCents ?? 1000,
              sample.maxPerOrder ?? 10,
            ]
          );
          resolvedProductMap.set(skuCode, {
            id: ins.insertId,
            skuCode,
            name: sample.productName || skuCode,
          });
        }
      }
    }

    // Bulk insert encrypted card keys in chunks of 500
    const insertedPerProduct = new Map<number, number>();
    for (let i = 0; i < readyRows.length; i += 500) {
      const chunk = readyRows.slice(i, i + 500);
      const values = chunk.map((r) => {
        const prod = resolvedProductMap.get(r.skuCode!)!;
        insertedPerProduct.set(prod.id, (insertedPerProduct.get(prod.id) ?? 0) + 1);
        return [
          prod.id,
          batchNo,
          encryptCardKey(r.cardKey),
          r.keyHash,
          maskCardKey(r.cardKey),
          r.remark || `批次 ${batchNo}`,
          'available',
        ];
      });
      await conn.query(
        `INSERT INTO card_keys
          (product_id, batch_no, key_code_encrypted, key_hash, key_mask, remark, status)
         VALUES ?`,
        [values]
      );
    }

    // Atomically increment products.stock_count and read exact new totals
    const affectedSkus: ExcelImportReport['affectedSkus'] = [];
    const affectedIds: Array<{ id: number; skuCode: string }> = [];

    for (const prod of resolvedProductMap.values()) {
      const added = insertedPerProduct.get(prod.id) ?? 0;
      if (added > 0) {
        await conn.query(
          'UPDATE products SET stock_count = stock_count + ?, version = version + 1 WHERE id = ?',
          [added, prod.id]
        );
      }
      const [freshProd] = await conn.query<RowDataPacket[]>(
        'SELECT stock_count FROM products WHERE id = ? LIMIT 1',
        [prod.id]
      );
      affectedSkus.push({
        skuCode: prod.skuCode,
        productName: prod.name,
        addedCount: added,
        newStockCount: Number(freshProd[0]?.stock_count ?? 0),
      });
      affectedIds.push({ id: prod.id, skuCode: prod.skuCode });
    }

    // Record import batch log
    await conn.query(
      `INSERT INTO import_batches
        (batch_no, admin_user_id, admin_username, filename, mode, target_product_id,
         total_rows, inserted_rows, duplicate_rows, invalid_rows, error_summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        batchNo,
        input.admin.id,
        input.admin.username,
        input.filename.slice(0, 255),
        input.mode,
        input.targetProductId ?? null,
        totalRows,
        readyRows.length,
        duplicateInFile + duplicateInDb,
        invalidRows,
        JSON.stringify(issues.slice(0, 50)),
      ]
    );

    return { affectedSkus, affectedIds };
  });

  // Update Bloom Filter & push live stock replenishment to storefront clients immediately
  for (const item of committed.affectedIds) {
    cacheGuard.registerValidKey(BLOOM_PRODUCT_ID(item.id));
    cacheGuard.registerValidKey(BLOOM_PRODUCT_SKU(item.skuCode));
  }
  await refreshStockAndBroadcast('excel_batch_import', committed.affectedIds);

  await recordAuditLog({
    actorId: input.admin.id,
    actorUsername: input.admin.username,
    actorRole: input.admin.role,
    action: 'EXCEL_BATCH_IMPORT',
    targetType: 'import_batch',
    targetId: batchNo,
    detail: {
      filename: input.filename,
      mode: input.mode,
      insertedRows: readyRows.length,
      duplicates: duplicateInFile + duplicateInDb,
      invalidRows,
    },
    ipAddress: input.ip,
  });

  return {
    dryRun: false,
    batchNo,
    mode: input.mode,
    totalRows,
    validRows: readyRows.length,
    insertedRows: readyRows.length,
    duplicateInFile,
    duplicateInDb,
    invalidRows,
    affectedSkus: committed.affectedSkus,
    issues,
  };
}

export async function listImportBatches() {
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT ib.*, p.sku_code AS target_sku_code
    FROM import_batches ib
    LEFT JOIN products p ON p.id = ib.target_product_id
    ORDER BY ib.created_at DESC
    LIMIT 30
  `);

  return rows.map((r) => ({
    id: Number(r.id),
    batchNo: String(r.batch_no),
    adminUsername: String(r.admin_username),
    filename: String(r.filename),
    mode: String(r.mode),
    targetSkuCode: r.target_sku_code ? String(r.target_sku_code) : null,
    totalRows: Number(r.total_rows),
    insertedRows: Number(r.inserted_rows),
    duplicateRows: Number(r.duplicate_rows),
    invalidRows: Number(r.invalid_rows),
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export async function listAuditLogs(limit = 60) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, actor_username, actor_role, action, target_type, target_id, detail_json, ip_address, created_at
     FROM audit_logs
     ORDER BY id DESC
     LIMIT ?`,
    [Math.min(limit, 200)]
  );

  return rows.map((r) => ({
    id: Number(r.id),
    actorUsername: String(r.actor_username),
    actorRole: String(r.actor_role),
    action: String(r.action),
    targetType: String(r.target_type),
    targetId: String(r.target_id),
    detail: r.detail_json,
    ipAddress: r.ip_address ? String(r.ip_address) : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
