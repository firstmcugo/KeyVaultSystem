import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { env } from '../config/env.js';
import { hashPassword } from '../security/auth.js';
import { encryptCardKey, hashCardKey, maskCardKey } from '../security/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface SeedProductSpec {
  skuCode: string;
  name: string;
  category: string;
  description: string;
  deliveryNote: string;
  priceCents: number;
  maxPerOrder: number;
  initialKeyCount: number;
  keyPrefix: string;
}

const SEED_PRODUCTS: SeedProductSpec[] = [
  {
    skuCode: 'CLOUD-PRO-30D',
    name: 'CloudCompute 算力节点 30 天标准卡',
    category: '算力与云服务',
    description: '适用于 4 vCPU / 8 GB 节点实例月度抵扣，即充即用，支持叠加续费。',
    deliveryNote: '支付宝付款成功后 1 秒内自动发放 16 位激活卡密。',
    priceCents: 4900,
    maxPerOrder: 10,
    initialKeyCount: 28,
    keyPrefix: 'CC30',
  },
  {
    skuCode: 'DEV-API-100K',
    name: 'OpenGateway API 100 万 Token 充值卡',
    category: '开发者额度',
    description: '全模型通用额度卡密，无月度清零限制，支持团队账号批量核销。',
    deliveryNote: '单笔最高可购 20 张，支付宝付款完成后支持一键导出 TXT。',
    priceCents: 8800,
    maxPerOrder: 20,
    initialKeyCount: 16,
    keyPrefix: 'OG1M',
  },
  {
    skuCode: 'AI-IDE-PRO-30D',
    name: 'CodePilot Pro 开发者月度订阅兑换码',
    category: '软件授权',
    description: '官方渠道正版 30 天专业版兑换码，支持全球区账号激活。',
    deliveryNote: '支付宝付款成功后系统自动核销并展示卡密明文。',
    priceCents: 6500,
    maxPerOrder: 5,
    initialKeyCount: 11,
    keyPrefix: 'CP30',
  },
  {
    skuCode: 'STORAGE-1TB-1Y',
    name: 'VaultDrive 1TB 加密归档年卡',
    category: '存储与备份',
    description: '端到端零知识加密网盘年度兑换码，含 12 个月版本快照与高速同步通道。',
    deliveryNote: '低库存批次，余量实时同步；每个账号每年限叠加 3 张。',
    priceCents: 16800,
    maxPerOrder: 3,
    initialKeyCount: 3, // Low stock warning state
    keyPrefix: 'VD1Y',
  },
  {
    skuCode: 'DESIGN-PRO-90D',
    name: 'StudioKit 专业设计套件 90 天授权码',
    category: '软件授权',
    description: '含桌面端全组件库与离线字体授权，单设备绑定，支持官方验真。',
    deliveryNote: '当前批次已售罄，库存为 0 时自动禁用下单入口。',
    priceCents: 12900,
    maxPerOrder: 5,
    initialKeyCount: 0, // Sold-out state (verifies cannot order when stock == 0)
    keyPrefix: 'SK90',
  },
  {
    skuCode: 'TEST-ALIPAY-1YUAN',
    name: '1 元自动发卡流程体验卡',
    category: '小额体验',
    description: '专用于快速测试支付宝下单锁库、自动发货、实时库存扣减与自助查单。',
    deliveryNote: '支付宝支付确认后立即返回卡密，库存余额同步减少。',
    priceCents: 100,
    maxPerOrder: 5,
    initialKeyCount: 15,
    keyPrefix: 'TEST',
  },
];

function generateDemoKey(prefix: string): string {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${seg()}-${seg()}-${seg()}`;
}

export async function initializeDatabase(): Promise<void> {
  const schemaCandidates = [
    path.resolve(__dirname, '../../../database/schema.sql'),
    path.resolve(__dirname, '../../../../../database/schema.sql'),
    path.resolve(process.cwd(), 'database/schema.sql'),
    path.resolve(process.cwd(), '../database/schema.sql'),
  ];
  const schemaPath = schemaCandidates.find((p) => existsSync(p)) ?? schemaCandidates[0];
  const schemaSql = await fs.readFile(schemaPath, 'utf8');

  const conn = await mysql.createConnection({
    host: env.MYSQL_HOST,
    port: env.MYSQL_PORT,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    multipleStatements: true,
    timezone: '+08:00',
  });

  try {
    console.log(`[DB Init] Applying schema from ${schemaPath}...`);
    await conn.query(schemaSql);
    await conn.changeUser({ database: env.MYSQL_DATABASE });

    // Ensure payment_channel column default is alipay & refunded_amount_cents exists for pre-existing schemas
    await conn.query(
      `ALTER TABLE orders MODIFY COLUMN payment_channel VARCHAR(32) NOT NULL DEFAULT 'alipay'`
    );
    const [refundCol] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'refunded_amount_cents'`,
      [env.MYSQL_DATABASE]
    );
    if (refundCol.length === 0) {
      await conn.query(
        `ALTER TABLE orders ADD COLUMN refunded_amount_cents BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER total_amount_cents`
      );
      console.log('[DB Init] Added refunded_amount_cents column to orders table.');
    }

    // 1. Seed initial admin user if not present
    const [existingAdmins] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT id FROM users WHERE username = ? LIMIT 1',
      [env.ADMIN_USERNAME]
    );
    if (existingAdmins.length === 0) {
      const adminHash = await hashPassword(env.ADMIN_PASSWORD);
      await conn.query(
        'INSERT INTO users (username, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)',
        [env.ADMIN_USERNAME, env.ADMIN_EMAIL, adminHash, 'admin', 'active']
      );
      console.log(`[DB Init] Created admin user: ${env.ADMIN_USERNAME}`);
    } else {
      console.log(`[DB Init] Admin user "${env.ADMIN_USERNAME}" already exists.`);
    }

    // 2. Seed initial demo buyer user
    let demoBuyerId: number;
    const [existingBuyer] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT id FROM users WHERE username = ? LIMIT 1',
      ['demo_buyer']
    );
    if (existingBuyer.length === 0) {
      const buyerHash = await hashPassword('Buyer@2026');
      const [res] = await conn.query<mysql.ResultSetHeader>(
        'INSERT INTO users (username, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)',
        ['demo_buyer', 'buyer@keyvault.local', buyerHash, 'user', 'active']
      );
      demoBuyerId = res.insertId;
      console.log('[DB Init] Created demo buyer user: demo_buyer / Buyer@2026');
    } else {
      demoBuyerId = Number(existingBuyer[0].id);
    }

    // 3. Seed products & encrypted card keys (insert any missing seed SKUs idempotently)
    const insertedProducts = new Map<string, { id: number; name: string; priceCents: number }>();
    for (const spec of SEED_PRODUCTS) {
      const [existingProd] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT id, name, price_cents FROM products WHERE sku_code = ? LIMIT 1',
        [spec.skuCode]
      );
      if (existingProd.length > 0) {
        insertedProducts.set(spec.skuCode, {
          id: Number(existingProd[0].id),
          name: String(existingProd[0].name),
          priceCents: Number(existingProd[0].price_cents),
        });
        continue;
      }

      const [insertRes] = await conn.query<mysql.ResultSetHeader>(
        `INSERT INTO products
          (sku_code, name, category, description, delivery_note, price_cents, stock_count, max_per_order, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        [
          spec.skuCode,
          spec.name,
          spec.category,
          spec.description,
          spec.deliveryNote,
          spec.priceCents,
          spec.initialKeyCount,
          spec.maxPerOrder,
        ]
      );
      const productId = insertRes.insertId;
      insertedProducts.set(spec.skuCode, {
        id: productId,
        name: spec.name,
        priceCents: spec.priceCents,
      });

      if (spec.initialKeyCount > 0) {
        const rows: Array<Array<string | number>> = [];
        for (let i = 0; i < spec.initialKeyCount; i++) {
          const plain = generateDemoKey(spec.keyPrefix);
          rows.push([
            productId,
            'SEED-INIT',
            encryptCardKey(plain),
            hashCardKey(plain),
            maskCardKey(plain),
            '数据库预置库存',
            'available',
          ]);
        }
        await conn.query(
          `INSERT INTO card_keys
            (product_id, batch_no, key_code_encrypted, key_hash, key_mask, remark, status)
           VALUES ?`,
          [rows]
        );
      }
      console.log(`[DB Init] Seeded SKU ${spec.skuCode} (${spec.initialKeyCount} keys)`);
    }

    // 4. Seed 2 historical delivered Alipay orders if orders table is completely empty
    const [orderCountRows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT COUNT(*) AS cnt FROM orders'
    );
    if (Number(orderCountRows[0]?.cnt ?? 0) === 0) {
      const sampleProd = insertedProducts.get('CLOUD-PRO-30D');
      if (sampleProd) {
        const secretHash = await hashPassword('888888');
        const sampleKeyPlain = generateDemoKey('CC30');
        const [ordRes] = await conn.query<mysql.ResultSetHeader>(
          `INSERT INTO orders
            (order_no, idempotency_key, user_id, buyer_username_snapshot, contact_email,
             query_secret_hash, product_id, sku_code_snapshot, product_name_snapshot,
             unit_price_cents, quantity, total_amount_cents, status, payment_channel,
             payment_trade_no, client_ip, expires_at, paid_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'delivered', 'alipay', ?, '127.0.0.1',
                   DATE_ADD(NOW(), INTERVAL 15 MINUTE), NOW(), NOW())`,
          [
            'KV20261230-SEED0001',
            'seed-idem-0001',
            demoBuyerId,
            'demo_buyer',
            'buyer@keyvault.local',
            secretHash,
            sampleProd.id,
            'CLOUD-PRO-30D',
            sampleProd.name,
            sampleProd.priceCents,
            sampleProd.priceCents,
            'ALI20261230SEED0001',
          ]
        );
        const orderId = ordRes.insertId;
        const [keyRes] = await conn.query<mysql.ResultSetHeader>(
          `INSERT INTO card_keys
            (product_id, batch_no, key_code_encrypted, key_hash, key_mask, remark, status, order_id, sold_at)
           VALUES (?, 'SEED-INIT', ?, ?, ?, '演示已售记录', 'sold', ?, NOW())`,
          [
            sampleProd.id,
            encryptCardKey(sampleKeyPlain),
            hashCardKey(sampleKeyPlain),
            maskCardKey(sampleKeyPlain),
            orderId,
          ]
        );
        await conn.query('INSERT INTO order_items (order_id, card_key_id) VALUES (?, ?)', [
          orderId,
          keyRes.insertId,
        ]);
        await conn.query('UPDATE products SET sold_count = sold_count + 1 WHERE id = ?', [
          sampleProd.id,
        ]);
        console.log('[DB Init] Seeded sample delivered Alipay order: KV20261230-SEED0001 (query secret: 888888)');
      }
    }

    console.log('[DB Init] Done.');
  } finally {
    await conn.end();
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  initializeDatabase().catch((err) => {
    console.error('[DB Init] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
