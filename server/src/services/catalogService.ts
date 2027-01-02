import type { RowDataPacket } from 'mysql2/promise';
import type { ProductDTO, StockUpdateEvent } from '../../../shared/types.js';
import { pool } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { sseHub } from '../realtime/sseHub.js';
import {
  resolveStockoutAlertsForProducts,
  sendBuyerRestockBackInStockEmails,
} from './emailService.js';
import { ensureMarketingSchema, parseTierPricingJson } from './marketingService.js';

let productTypeSchemaEnsured = false;

/**
 * Idempotent zero-downtime migration ensuring `product_type` ('card_key' | 'account')
 * exists on both `products` and `orders` in existing MySQL databases.
 */
export async function ensureProductTypeSchema(): Promise<void> {
  if (productTypeSchemaEnsured) return;
  for (const tbl of ['products', 'orders']) {
    const [colRows] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_TYPE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'product_type'
       LIMIT 1`,
      [tbl]
    );
    if (colRows.length === 0) {
      const afterCol = tbl === 'products' ? 'status' : 'product_name_snapshot';
      await pool.query(
        `ALTER TABLE \`${tbl}\` ADD COLUMN \`product_type\` ENUM('card_key', 'account') NOT NULL DEFAULT 'card_key' AFTER \`${afterCol}\``
      );
    } else {
      const colType = String(colRows[0]?.COLUMN_TYPE ?? '');
      if (!colType.includes("'account'")) {
        await pool.query(
          `ALTER TABLE \`${tbl}\` MODIFY COLUMN \`product_type\` ENUM('card_key', 'account') NOT NULL DEFAULT 'card_key'`
        );
      }
    }
  }
  productTypeSchemaEnsured = true;
}

const CACHE_KEY_ACTIVE_CATALOG = 'catalog:active:v1';
const CACHE_KEY_PRODUCT_ID = (id: number) => `product:id:${id}`;
export const CACHE_KEY_PRODUCT_SKU = (sku: string) => `product:sku:${sku.toUpperCase()}`;

export const BLOOM_PRODUCT_ID = (id: number) => `pid:${id}`;
export const BLOOM_PRODUCT_SKU = (sku: string) => `sku:${sku.toUpperCase()}`;
export const BLOOM_ORDER_NO = (orderNo: string) => `ord:${orderNo.toUpperCase()}`;
export const BLOOM_ORDER_EMAIL = (email: string) => `oemail:${email.trim().toLowerCase()}`;

function mapProductRow(row: RowDataPacket): ProductDTO {
  return {
    id: Number(row.id),
    skuCode: String(row.sku_code),
    name: String(row.name),
    category: String(row.category),
    description: String(row.description ?? ''),
    deliveryNote: String(row.delivery_note ?? ''),
    priceCents: Number(row.price_cents),
    currency: String(row.currency ?? 'CNY'),
    stockCount: Number(row.stock_count),
    soldCount: Number(row.sold_count),
    maxPerOrder: Number(row.max_per_order),
    status: row.status === 'inactive' ? 'inactive' : 'active',
    productType: row.product_type === 'account' ? 'account' : 'card_key',
    tierPricing: parseTierPricingJson(row.tier_pricing_json),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * Warm up Bloom Filter on server boot with all valid product IDs, SKU codes, and order numbers.
 */
export async function warmUpBloomFilter(): Promise<{ products: number; orders: number }> {
  const keys: string[] = [];
  const [productRows] = await pool.query<RowDataPacket[]>('SELECT id, sku_code FROM products');
  for (const r of productRows) {
    keys.push(BLOOM_PRODUCT_ID(Number(r.id)));
    keys.push(BLOOM_PRODUCT_SKU(String(r.sku_code)));
  }

  const [orderRows] = await pool.query<RowDataPacket[]>('SELECT order_no, contact_email FROM orders');
  for (const r of orderRows) {
    keys.push(BLOOM_ORDER_NO(String(r.order_no)));
    if (r.contact_email) {
      keys.push(BLOOM_ORDER_EMAIL(String(r.contact_email)));
    }
  }

  cacheGuard.rebuildBloomFilter(keys);
  return { products: productRows.length, orders: orderRows.length };
}

/**
 * Public active product catalog protected by Logical-Expiration (SWR) + SingleFlight
 * so sudden traffic spikes never trigger a Cache Breakdown on the storefront homepage.
 */
export async function getActiveCatalog(): Promise<ProductDTO[]> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();
  return cacheGuard.getWithLogicalExpire<ProductDTO[]>({
    cacheKey: CACHE_KEY_ACTIVE_CATALOG,
    logicalTtlSeconds: 20,
    physicalTtlSeconds: 300,
    loader: async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, sku_code, name, category, description, delivery_note,
                price_cents, currency, stock_count, sold_count, max_per_order, status,
                product_type, tier_pricing_json, updated_at
         FROM products
         WHERE status = 'active'
         ORDER BY (stock_count > 0) DESC, id ASC`
      );
      return rows.map(mapProductRow);
    },
  });
}

/**
 * Point lookup by numeric ID or SKU code protected by Bloom Filter + Null-Object Cache + SingleFlight Mutex.
 */
export async function getProductByIdOrSku(idOrSku: string): Promise<ProductDTO | null> {
  await ensureProductTypeSchema();
  await ensureMarketingSchema();
  const trimmed = idOrSku.trim();
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return cacheGuard.getOrLoad<ProductDTO>({
      cacheKey: CACHE_KEY_PRODUCT_ID(id),
      bloomKey: BLOOM_PRODUCT_ID(id),
      loader: async () => {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT id, sku_code, name, category, description, delivery_note,
                  price_cents, currency, stock_count, sold_count, max_per_order, status,
                  product_type, tier_pricing_json, updated_at
           FROM products
           WHERE id = ? AND status = 'active'
           LIMIT 1`,
          [id]
        );
        return rows[0] ? mapProductRow(rows[0]) : null;
      },
    });
  }

  const normalizedSku = trimmed.toUpperCase();
  if (!/^[A-Z0-9_-]{2,64}$/.test(normalizedSku)) {
    return null;
  }

  return cacheGuard.getOrLoad<ProductDTO>({
    cacheKey: CACHE_KEY_PRODUCT_SKU(normalizedSku),
    bloomKey: BLOOM_PRODUCT_SKU(normalizedSku),
    loader: async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, sku_code, name, category, description, delivery_note,
                price_cents, currency, stock_count, sold_count, max_per_order, status,
                product_type, tier_pricing_json, updated_at
         FROM products
         WHERE sku_code = ? AND status = 'active'
         LIMIT 1`,
        [normalizedSku]
      );
      return rows[0] ? mapProductRow(rows[0]) : null;
    },
  });
}

/**
 * Build a live stock snapshot directly from MySQL and broadcast to all connected SSE clients.
 * Also invalidates stale catalog & affected product caches so HTTP reads see fresh stock immediately.
 */
export async function refreshStockAndBroadcast(
  reason: string,
  affectedProducts?: Array<{ id: number; skuCode?: string }>,
  options?: { skipBloomRegister?: boolean }
): Promise<StockUpdateEvent> {
  const keysToInvalidate = [CACHE_KEY_ACTIVE_CATALOG];
  if (affectedProducts) {
    for (const p of affectedProducts) {
      keysToInvalidate.push(CACHE_KEY_PRODUCT_ID(p.id));
      if (!options?.skipBloomRegister) {
        cacheGuard.registerValidKey(BLOOM_PRODUCT_ID(p.id));
      }
      if (p.skuCode) {
        keysToInvalidate.push(CACHE_KEY_PRODUCT_SKU(p.skuCode));
        if (!options?.skipBloomRegister) {
          cacheGuard.registerValidKey(BLOOM_PRODUCT_SKU(p.skuCode));
        }
      }
    }
  }
  await cacheGuard.invalidate(...keysToInvalidate);

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, sku_code, stock_count, sold_count, status
     FROM products
     ORDER BY id ASC`
  );

  const event: StockUpdateEvent = {
    type: 'stock_delta',
    timestamp: new Date().toISOString(),
    reason,
    products: rows.map((r) => ({
      id: Number(r.id),
      skuCode: String(r.sku_code),
      stockCount: Number(r.stock_count),
      soldCount: Number(r.sold_count),
      status: r.status === 'inactive' ? 'inactive' : 'active',
    })),
  };

  const affectedIdSet =
    affectedProducts && affectedProducts.length > 0
      ? new Set(affectedProducts.map((p) => p.id))
      : null;
  const restockedProductIds = event.products
    .filter((p) => p.stockCount > 0 && (!affectedIdSet || affectedIdSet.has(p.id)))
    .map((p) => p.id);
  if (restockedProductIds.length > 0) {
    await resolveStockoutAlertsForProducts(restockedProductIds);
    void sendBuyerRestockBackInStockEmails(restockedProductIds).catch((err) => {
      console.warn('[RestockNotify] Async buyer alert error:', err);
    });
  }

  await sseHub.broadcastStockUpdate(event);
  return event;
}

export async function getInitialStockSnapshot(): Promise<StockUpdateEvent> {
  const catalog = await getActiveCatalog();
  return {
    type: 'stock_snapshot',
    timestamp: new Date().toISOString(),
    products: catalog.map((p) => ({
      id: p.id,
      skuCode: p.skuCode,
      stockCount: p.stockCount,
      soldCount: p.soldCount,
      status: p.status,
    })),
  };
}
