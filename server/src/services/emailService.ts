import nodemailer, { type Transporter } from 'nodemailer';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AdminOrderNotificationRecordDTO,
  AdminRestockAlertSettingsDTO,
  AuthUser,
  DeliveredKeyItem,
  EmailNotificationStatus,
  EmailRuntimeStatusDTO,
  EmailVerificationPurpose,
  OrderDTO,
  OrderEmailNotificationDTO,
  StockoutNotificationRecordDTO,
} from '../../../shared/types.js';
import {
  CARD_KEY_USAGE_URL,
  DEFAULT_EMAIL_SITE_URL,
  env,
} from '../config/env.js';
import { pool } from '../db/pool.js';
import { decryptCardKey } from '../security/crypto.js';
import { recordAuditLog } from './authService.js';
import { getSiteConfig } from './siteSettingsService.js';
import { ensureMarketingSchema } from './marketingService.js';

export type OrderEmailEventType = 'order_delivered' | 'order_paid_pending_fulfillment';

export class EmailServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface RenderedOrderEmail {
  subject: string;
  text: string;
  html: string;
}

export interface OrderEmailPayload {
  orderNo: string;
  alipayTradeNo: string | null;
  contactEmail: string;
  productName: string;
  skuCode: string;
  deliveryNote: string;
  unitPriceCents: number;
  quantity: number;
  productType?: 'card_key' | 'account';
  totalAmountCents: number;
  paidAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  deliveredKeys: DeliveredKeyItem[];
  eventType: OrderEmailEventType;
  siteUrl?: string;
  cardKeyUsageUrl?: string;
}

export function resolveEmailSiteUrl(siteUrl?: string): string {
  const candidate =
    typeof siteUrl === 'string' && siteUrl.trim().length > 0
      ? siteUrl.trim()
      : env.EMAIL_SITE_URL.trim() || DEFAULT_EMAIL_SITE_URL;
  return candidate.replace(/\/+$/, '');
}

const MAX_AUTO_RETRY_ATTEMPTS = 3;
const RETRY_BACKOFF_SECONDS = [30, 120];
export const ADMIN_RESTOCK_EMAIL_SETTING_KEY = 'admin_restock_email';
const EMAIL_ADDRESS_RE = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]{2,}$/;

let cachedTransport: Transporter | null = null;
let cachedTransportSignature = '';
let testTransportOverride: Transporter | null = null;
let tableEnsured = false;
let stockoutTablesEnsured = false;
let adminOrderTableEnsured = false;

export function setEmailTransportForTests(transport: Transporter | null): void {
  testTransportOverride = transport;
}

export function getEmailRuntimeStatus(): EmailRuntimeStatusDTO {
  const host = env.SMTP_HOST.trim();
  const port = env.SMTP_PORT;
  const secure =
    env.SMTP_SECURE === 'true'
      ? true
      : env.SMTP_SECURE === 'false'
        ? false
        : port === 465;
  const user = env.SMTP_USER.trim();
  const pass = env.SMTP_PASS;
  const fromEmail = env.SMTP_FROM_EMAIL.trim() || user;
  const fromName = env.SMTP_FROM_NAME.trim() || '淘淘快递员';

  const missing: string[] = [];
  if (!host) missing.push('SMTP_HOST');
  if (!user) missing.push('SMTP_USER');
  if (!pass) missing.push('SMTP_PASS');
  if (!fromEmail) missing.push('SMTP_FROM_EMAIL');

  const configured = missing.length === 0;
  return {
    configured,
    host: host || null,
    port,
    secure,
    fromEmail: fromEmail || null,
    fromName,
    ...(configured
      ? {}
      : {
          missingMessage: `未配置 SMTP 发信参数（缺少 ${missing.join(' / ')}），请在项目根目录 .env 中配置后重启后端即可自动发信。`,
        }),
  };
}

function getOrCreateTransport(): { transporter: Transporter; fromHeader: string } | null {
  const status = getEmailRuntimeStatus();
  if (testTransportOverride) {
    const fromEmail = status.fromEmail || 'noreply@keyvault.local';
    const fromHeader = `"${status.fromName.replace(/"/g, '')}" <${fromEmail}>`;
    return { transporter: testTransportOverride, fromHeader };
  }

  if (!status.configured || !status.host || !status.fromEmail) {
    return null;
  }

  const signature = `${status.host}:${status.port}:${status.secure}:${env.SMTP_USER}:${status.fromEmail}`;
  if (!cachedTransport || cachedTransportSignature !== signature) {
    cachedTransport = nodemailer.createTransport({
      host: status.host,
      port: status.port,
      secure: status.secure,
      auth: {
        user: env.SMTP_USER.trim(),
        pass: env.SMTP_PASS,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    cachedTransportSignature = signature;
  }

  const safeFromName = status.fromName.replace(/[\r\n"]/g, '');
  return {
    transporter: cachedTransport,
    fromHeader: `"${safeFromName}" <${status.fromEmail}>`,
  };
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatYuanCents(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

function formatDateTimeCn(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  // Display in Asia/Shanghai (+08:00) consistently
  const shanghaiMs = d.getTime() + 8 * 3600 * 1000;
  const s = new Date(shanghaiMs);
  return `${s.getUTCFullYear()}-${pad(s.getUTCMonth() + 1)}-${pad(s.getUTCDate())} ${pad(
    s.getUTCHours()
  )}:${pad(s.getUTCMinutes())}:${pad(s.getUTCSeconds())}`;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown SMTP error');
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 480);
}

/**
 * Pure, testable email renderer for post-payment order confirmation & card-key delivery.
 */
export function buildOrderEmailContent(payload: OrderEmailPayload): RenderedOrderEmail {
  const isDelivered = payload.eventType === 'order_delivered' && payload.deliveredKeys.length > 0;
  const isAccount = payload.productType === 'account';
  const unitLabel = isAccount ? '个' : '张';
  const subject = isDelivered
    ? isAccount
      ? `[淘淘快递员] 支付成功与成品号自动发货凭证 - ${payload.orderNo}`
      : `[淘淘快递员] 支付成功与自动发卡凭证 - ${payload.orderNo}`
    : `[淘淘快递员] 订单支付成功确认通知 - ${payload.orderNo}`;

  const siteBase = resolveEmailSiteUrl(payload.siteUrl);
  const unitPrice = formatYuanCents(payload.unitPriceCents);
  const totalAmount = formatYuanCents(payload.totalAmountCents);
  const paidTime = formatDateTimeCn(payload.paidAt);
  const deliveredTime = formatDateTimeCn(payload.deliveredAt);

  // Plain text version
  const textLines: string[] = [
    isDelivered
      ? isAccount
        ? '您好，您的订单已完成支付宝付款并自动发放成品号账号密码，以下是您的订单与凭证信息：'
        : '您好，您的订单已完成支付宝付款并自动发货，以下是您的订单与卡密凭证信息：'
      : '您好，我们已收到您的支付宝付款。由于延迟支付时原库存已被释放，管理员将尽快为您补发或处理退款。',
    '',
    '========== 订单核对信息 ==========',
    `商户订单号：${payload.orderNo}`,
    `支付宝交易号：${payload.alipayTradeNo ?? '—'}`,
    `商品名称：${payload.productName}`,
    `商品规格 SKU：${payload.skuCode}`,
    `购买数量：${payload.quantity} ${unitLabel}`,
    `商品单价：${unitPrice}`,
    `实付金额：${totalAmount}（支付宝 Alipay）`,
    `接收与核对邮箱：${payload.contactEmail}`,
    `支付时间：${paidTime}`,
  ];

  const keyConfidentialityRemark = isAccount
    ? '请妥善保管账号密码，建议登录后及时修改密码'
    : '请保密使用，切勿传播';

  if (isDelivered) {
    textLines.push(`发货时间：${deliveredTime}`);
    textLines.push('');
    textLines.push(
      isAccount
        ? `========== 已发放成品号账号密码（共 ${payload.deliveredKeys.length} 个）==========`
        : `========== 已发放卡密（共 ${payload.deliveredKeys.length} 张）==========`
    );
    payload.deliveredKeys.forEach((k, idx) => {
      textLines.push(`${idx + 1}. ${k.keyCode}  [备注: ${keyConfidentialityRemark}]`);
    });
    if (!isAccount) {
      const usageUrl = payload.cardKeyUsageUrl?.trim() || CARD_KEY_USAGE_URL;
      textLines.push('');
      textLines.push(`卡密使用地址：${usageUrl}`);
    }
    if (payload.deliveryNote) {
      textLines.push(`使用说明：${payload.deliveryNote}`);
    }
  }

  textLines.push(
    '',
    '========== 自助查单提示 ==========',
    `官网地址：${siteBase}`,
    `您可随时访问 ${siteBase} 进入「查单提取」，输入本订单号或本邮箱并配合下单设置的提取密码再次查看与导出 TXT。`,
    '安全提示：请妥善保管卡密/成品号与提取密码，勿向他人泄露。本邮件由系统自动发出，请勿直接回复。'
  );

  // Apple-HIG minimalist HTML version
  const keysHtml = isDelivered
    ? `
      <div style="margin-top:24px;">
        <div style="font-size:13px;font-weight:600;color:#1D1D1F;margin-bottom:10px;">
          ${
            isAccount
              ? `已发放成品号账号密码（共 ${payload.deliveredKeys.length} 个）`
              : `已发放卡密明细（共 ${payload.deliveredKeys.length} 张）`
          }
        </div>
        <div style="background:#F5F5F7;border:1px solid #E5E5EA;border-radius:12px;padding:12px 14px;">
          ${payload.deliveredKeys
            .map(
              (k, idx) => `
            <div style="padding:8px 10px;${idx > 0 ? 'border-top:1px solid #E5E5EA;' : ''}font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:14px;color:#1D1D1F;word-break:break-all;">
              <span style="color:#86868B;margin-right:8px;">#${idx + 1}</span><strong>${escapeHtml(k.keyCode)}</strong><div style="font-size:12px;color:#6E6E73;margin-top:3px;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">备注：${escapeHtml(keyConfidentialityRemark)}</div>
            </div>`
            )
            .join('')}
        </div>
        ${
          !isAccount
            ? `<div style="margin-top:12px;padding:10px 14px;background:#F0F7FF;border:1px solid #CFE3FA;border-radius:12px;font-size:13px;line-height:1.6;color:#1D1D1F;">
          <span style="color:#6E6E73;margin-right:6px;">卡密使用地址：</span><a href="${escapeHtml(payload.cardKeyUsageUrl?.trim() || CARD_KEY_USAGE_URL)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;font-weight:600;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;word-break:break-all;">${escapeHtml(payload.cardKeyUsageUrl?.trim() || CARD_KEY_USAGE_URL)}</a>
        </div>`
            : ''
        }
        ${
          payload.deliveryNote
            ? `<p style="margin:10px 0 0;font-size:12.5px;line-height:1.6;color:#6E6E73;">使用说明：${escapeHtml(payload.deliveryNote)}</p>`
            : ''
        }
      </div>`
    : `
      <div style="margin-top:20px;padding:14px 16px;background:#FFF8EB;border:1px solid #F5D48A;border-radius:12px;font-size:13px;line-height:1.65;color:#7A4F01;">
        系统已核验到您的支付宝付款成功，但因支付完成时预锁库存已释放，当前正在等待人工补发或全额退款处理。请保留本邮件订单号以便核对。
      </div>`;

  const rowStyle =
    'padding:9px 0;border-bottom:1px solid #F0F0F2;font-size:13.5px;vertical-align:top;';
  const labelStyle = `${rowStyle}color:#86868B;width:128px;`;
  const valStyle = `${rowStyle}color:#1D1D1F;font-weight:500;text-align:right;`;
  const monoValStyle = `${valStyle}font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#F5F5F7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;color:#1D1D1F;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:18px;overflow:hidden;box-shadow:0 6px 24px rgba(0,0,0,0.05);">
    <div style="padding:24px 28px 18px;border-bottom:1px solid #F0F0F2;">
      <div style="font-size:12px;letter-spacing:0.06em;color:#0071E3;font-weight:600;">淘淘快递员 · 自动发卡中心</div>
      <h1 style="margin:8px 0 6px;font-size:21px;line-height:1.3;font-weight:600;color:#1D1D1F;">
        ${isDelivered ? '支付成功，您的卡密已自动发货' : '订单支付成功确认通知'}
      </h1>
      <p style="margin:0;font-size:13.5px;color:#6E6E73;line-height:1.6;">
        ${
          isDelivered
            ? '感谢您的购买。系统已完成支付宝实付核验并扣减库存，以下为完整订单核对单与卡密凭证。'
            : '系统已完成支付宝实付核验，以下为您的订单核对凭证。'
        }
      </p>
    </div>

    <div style="padding:20px 28px 26px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
        <tr>
          <td style="${labelStyle}">商户订单号</td>
          <td style="${monoValStyle}">${escapeHtml(payload.orderNo)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">支付宝交易号</td>
          <td style="${monoValStyle}">${escapeHtml(payload.alipayTradeNo ?? '—')}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品名称</td>
          <td style="${valStyle}">${escapeHtml(payload.productName)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品规格 SKU</td>
          <td style="${monoValStyle}">${escapeHtml(payload.skuCode)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">单价 × 数量</td>
          <td style="${monoValStyle}">${escapeHtml(unitPrice)} × ${payload.quantity}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">实付总额</td>
          <td style="${monoValStyle}font-size:15px;color:#0071E3;">${escapeHtml(totalAmount)}（支付宝）</td>
        </tr>
        <tr>
          <td style="${labelStyle}">接收与核对邮箱</td>
          <td style="${monoValStyle}">${escapeHtml(payload.contactEmail)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">支付时间</td>
          <td style="${monoValStyle}">${escapeHtml(paidTime)}</td>
        </tr>
        ${
          isDelivered
            ? `<tr>
          <td style="${labelStyle}border-bottom:none;">发货时间</td>
          <td style="${monoValStyle}border-bottom:none;">${escapeHtml(deliveredTime)}</td>
        </tr>`
            : ''
        }
      </table>

      ${keysHtml}

      <div style="margin-top:24px;padding-top:18px;border-top:1px solid #F0F0F2;text-align:center;">
        <a href="${escapeHtml(siteBase)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px 22px;background:#0071E3;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13.5px;font-weight:500;">
          前往官网自助查单提取
        </a>
        <p style="margin:10px 0 0;font-size:12.5px;color:#6E6E73;line-height:1.6;">
          官网地址：<a href="${escapeHtml(siteBase)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(siteBase)}</a>
        </p>
        <p style="margin:8px 0 0;font-size:12px;color:#86868B;line-height:1.6;">
          随时可在「查单提取」输入 <strong>订单号</strong> 或 <strong>本接收邮箱</strong> + 下单设置的提取密码再次查看与导出。<br/>
          请妥善保管卡密信息，勿向他人泄露。本邮件由系统自动发送，请勿直接回复。
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export async function ensureEmailNotificationsTable(): Promise<void> {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_notifications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      order_no VARCHAR(40) NOT NULL,
      event_type ENUM('order_delivered', 'order_paid_pending_fulfillment') NOT NULL DEFAULT 'order_delivered',
      recipient_email VARCHAR(160) NOT NULL,
      subject VARCHAR(255) NOT NULL DEFAULT '',
      status ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      provider_message_id VARCHAR(255) NULL,
      last_error VARCHAR(500) NULL,
      next_retry_at DATETIME NULL,
      sent_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_email_notif_order_event (order_id, event_type),
      KEY idx_email_notif_status_retry (status, next_retry_at),
      KEY idx_email_notif_order_no (order_no),
      CONSTRAINT fk_email_notif_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  tableEnsured = true;
}

function mapEmailNotifRow(row: RowDataPacket): OrderEmailNotificationDTO {
  return {
    status: String(row.status) as EmailNotificationStatus,
    recipientEmail: String(row.recipient_email),
    attemptCount: Number(row.attempt_count ?? 0),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    lastError: row.last_error ? String(row.last_error) : null,
  };
}

export async function fetchOrderEmailNotification(
  orderId: number
): Promise<OrderEmailNotificationDTO | null> {
  try {
    await ensureEmailNotificationsTable();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT status, recipient_email, attempt_count, sent_at, last_error
       FROM email_notifications
       WHERE order_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      [orderId]
    );
    return rows[0] ? mapEmailNotifRow(rows[0]) : null;
  } catch {
    return null;
  }
}

export async function fetchOrderEmailNotificationMap(
  orderIds: number[]
): Promise<Map<number, OrderEmailNotificationDTO>> {
  const result = new Map<number, OrderEmailNotificationDTO>();
  if (orderIds.length === 0) return result;
  try {
    await ensureEmailNotificationsTable();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT order_id, status, recipient_email, attempt_count, sent_at, last_error
       FROM email_notifications
       WHERE order_id IN (?)
       ORDER BY id ASC`,
      [orderIds]
    );
    for (const row of rows) {
      result.set(Number(row.order_id), mapEmailNotifRow(row));
    }
  } catch {
    // Non-fatal fallback
  }
  return result;
}

async function loadOrderPayloadForEmail(
  orderId: number,
  eventType: OrderEmailEventType
): Promise<OrderEmailPayload | null> {
  const [orderRows] = await pool.query<RowDataPacket[]>(
    `SELECT o.*, p.delivery_note
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = ?
     LIMIT 1`,
    [orderId]
  );
  const row = orderRows[0];
  if (!row) return null;

  let deliveredKeys: DeliveredKeyItem[] = [];
  if (eventType === 'order_delivered') {
    const [keyRows] = await pool.query<RowDataPacket[]>(
      `SELECT ck.id, ck.key_code_encrypted, ck.key_mask, ck.remark, oi.delivered_at
       FROM order_items oi
       INNER JOIN card_keys ck ON ck.id = oi.card_key_id
       WHERE oi.order_id = ?
       ORDER BY oi.id ASC`,
      [orderId]
    );
    deliveredKeys = keyRows.map((k) => ({
      cardKeyId: Number(k.id),
      keyCode: decryptCardKey(String(k.key_code_encrypted)),
      keyMask: String(k.key_mask),
      remark: String(k.remark ?? ''),
      deliveredAt: new Date(k.delivered_at).toISOString(),
    }));
  }

  const siteCfg = await getSiteConfig().catch(() => null);

  return {
    orderNo: String(row.order_no),
    alipayTradeNo: row.payment_trade_no ? String(row.payment_trade_no) : null,
    contactEmail: String(row.contact_email),
    productName: String(row.product_name_snapshot),
    skuCode: String(row.sku_code_snapshot),
    deliveryNote: row.delivery_note ? String(row.delivery_note) : '',
    unitPriceCents: Number(row.unit_price_cents),
    quantity: Number(row.quantity),
    productType: row.product_type === 'account' ? 'account' : 'card_key',
    totalAmountCents: Number(row.total_amount_cents),
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    deliveredKeys,
    eventType,
    siteUrl: resolveEmailSiteUrl(),
    cardKeyUsageUrl: siteCfg?.cardKeyUsageUrl || CARD_KEY_USAGE_URL,
  };
}

export interface DispatchEmailResult {
  sent: boolean;
  skippedReplay?: boolean;
  notification: OrderEmailNotificationDTO;
  message: string;
}

/**
 * Core idempotent dispatcher for an order notification row.
 * Safe to invoke from post-payment trigger, background retry worker, or admin resend action.
 */
export async function dispatchOrderEmail(input: {
  orderId: number;
  eventType?: OrderEmailEventType;
  forceResend?: boolean;
  actor?: AuthUser;
  ipAddress?: string;
}): Promise<DispatchEmailResult> {
  await ensureEmailNotificationsTable();

  const eventType: OrderEmailEventType = input.eventType ?? 'order_delivered';
  const payload = await loadOrderPayloadForEmail(input.orderId, eventType);
  if (!payload) {
    throw new EmailServiceError(404, 'ORDER_NOT_FOUND', '订单不存在，无法发送邮件');
  }

  const rendered = buildOrderEmailContent(payload);

  // Ensure idempotent ledger row exists
  await pool.query(
    `INSERT IGNORE INTO email_notifications
      (order_id, order_no, event_type, recipient_email, subject, status, attempt_count)
     VALUES (?, ?, ?, ?, ?, 'pending', 0)`,
    [input.orderId, payload.orderNo, eventType, payload.contactEmail, rendered.subject]
  );

  const [existingRows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM email_notifications WHERE order_id = ? AND event_type = ? LIMIT 1`,
    [input.orderId, eventType]
  );
  const existing = existingRows[0];

  if (!input.forceResend && existing && existing.status === 'sent') {
    return {
      sent: true,
      skippedReplay: true,
      notification: mapEmailNotifRow(existing),
      message: `订单 ${payload.orderNo} 的确认邮件此前已发送至 ${payload.contactEmail}`,
    };
  }

  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    const errMsg =
      runtime.missingMessage ?? '未配置 SMTP 发信服务，请在 .env 中填写 SMTP 参数。';
    await pool.query(
      `UPDATE email_notifications
       SET status = 'skipped_unconfigured',
           subject = ?,
           recipient_email = ?,
           last_error = ?,
           next_retry_at = NULL
       WHERE order_id = ? AND event_type = ?`,
      [rendered.subject, payload.contactEmail, errMsg, input.orderId, eventType]
    );

    await recordAuditLog({
      actorId: input.actor?.id ?? null,
      actorUsername: input.actor?.username ?? 'system',
      actorRole: input.actor?.role ?? 'system',
      action: 'ORDER_EMAIL_SKIPPED_UNCONFIGURED',
      targetType: 'order',
      targetId: payload.orderNo,
      detail: { recipientEmail: payload.contactEmail, eventType },
      ipAddress: input.ipAddress,
    });

    const latest = await fetchOrderEmailNotification(input.orderId);
    return {
      sent: false,
      notification: latest ?? {
        status: 'skipped_unconfigured',
        recipientEmail: payload.contactEmail,
        attemptCount: Number(existing?.attempt_count ?? 0),
        sentAt: null,
        lastError: errMsg,
      },
      message: errMsg,
    };
  }

  const nextAttempt = Number(existing?.attempt_count ?? 0) + 1;
  await pool.query(
    `UPDATE email_notifications
     SET status = 'pending',
         subject = ?,
         recipient_email = ?,
         attempt_count = ?,
         next_retry_at = NULL
     WHERE order_id = ? AND event_type = ?`,
    [rendered.subject, payload.contactEmail, nextAttempt, input.orderId, eventType]
  );

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to: payload.contactEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });

    const messageId =
      typeof info?.messageId === 'string' ? info.messageId.slice(0, 250) : null;

    await pool.query(
      `UPDATE email_notifications
       SET status = 'sent',
           provider_message_id = ?,
           last_error = NULL,
           next_retry_at = NULL,
           sent_at = NOW()
       WHERE order_id = ? AND event_type = ?`,
      [messageId, input.orderId, eventType]
    );

    await recordAuditLog({
      actorId: input.actor?.id ?? null,
      actorUsername: input.actor?.username ?? 'system',
      actorRole: input.actor?.role ?? 'system',
      action: input.forceResend ? 'ADMIN_RESEND_ORDER_EMAIL' : 'ORDER_EMAIL_SENT',
      targetType: 'order',
      targetId: payload.orderNo,
      detail: {
        recipientEmail: payload.contactEmail,
        eventType,
        attempt: nextAttempt,
        messageId,
      },
      ipAddress: input.ipAddress,
    });

    const latest = await fetchOrderEmailNotification(input.orderId);
    return {
      sent: true,
      notification: latest ?? {
        status: 'sent',
        recipientEmail: payload.contactEmail,
        attemptCount: nextAttempt,
        sentAt: new Date().toISOString(),
        lastError: null,
      },
      message: `已成功发送订单信息与卡密凭证至 ${payload.contactEmail}`,
    };
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    const retryDelaySec =
      nextAttempt < MAX_AUTO_RETRY_ATTEMPTS
        ? RETRY_BACKOFF_SECONDS[Math.min(nextAttempt - 1, RETRY_BACKOFF_SECONDS.length - 1)]
        : null;

    await pool.query(
      `UPDATE email_notifications
       SET status = 'failed',
           last_error = ?,
           next_retry_at = ${retryDelaySec ? 'DATE_ADD(NOW(), INTERVAL ? SECOND)' : 'NULL'}
       WHERE order_id = ? AND event_type = ?`,
      retryDelaySec
        ? [cleanErr, retryDelaySec, input.orderId, eventType]
        : [cleanErr, input.orderId, eventType]
    );

    await recordAuditLog({
      actorId: input.actor?.id ?? null,
      actorUsername: input.actor?.username ?? 'system',
      actorRole: input.actor?.role ?? 'system',
      action: 'ORDER_EMAIL_FAILED',
      targetType: 'order',
      targetId: payload.orderNo,
      detail: {
        recipientEmail: payload.contactEmail,
        eventType,
        attempt: nextAttempt,
        error: cleanErr,
        willRetryInSec: retryDelaySec,
      },
      ipAddress: input.ipAddress,
    });

    const latest = await fetchOrderEmailNotification(input.orderId);
    return {
      sent: false,
      notification: latest ?? {
        status: 'failed',
        recipientEmail: payload.contactEmail,
        attemptCount: nextAttempt,
        sentAt: null,
        lastError: cleanErr,
      },
      message: `邮件发送失败：${cleanErr}`,
    };
  }
}

/**
 * Post-payment hook: persists initial email notification ledger immediately (fast DB write)
 * and launches SMTP delivery asynchronously so Alipay webhook/return latency is never impacted.
 */
export async function scheduleOrderPaymentEmail(
  order: OrderDTO,
  eventType: OrderEmailEventType = 'order_delivered'
): Promise<OrderEmailNotificationDTO | null> {
  try {
    await ensureEmailNotificationsTable();
    const runtime = getEmailRuntimeStatus();
    const initialStatus: EmailNotificationStatus = runtime.configured
      ? 'pending'
      : 'skipped_unconfigured';
    const initialErr = runtime.configured ? null : (runtime.missingMessage ?? null);
    const subject =
      eventType === 'order_delivered'
        ? `[淘淘快递员] 支付成功与自动发卡凭证 - ${order.orderNo}`
        : `[淘淘快递员] 订单支付成功确认通知 - ${order.orderNo}`;

    await pool.query(
      `INSERT IGNORE INTO email_notifications
        (order_id, order_no, event_type, recipient_email, subject, status, attempt_count, last_error)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [order.id, order.orderNo, eventType, order.contactEmail, subject, initialStatus, initialErr]
    );

    // Trigger asynchronous dispatch immediately (non-blocking)
    void dispatchOrderEmail({
      orderId: order.id,
      eventType,
      forceResend: false,
    }).catch((err) => {
      console.error(
        `[EmailService] Async dispatch error for order ${order.orderNo}:`,
        sanitizeErrorMessage(err)
      );
    });

    return {
      status: initialStatus,
      recipientEmail: order.contactEmail,
      attemptCount: 0,
      sentAt: null,
      lastError: initialErr,
    };
  } catch (err) {
    console.error(
      `[EmailService] Failed to schedule email for order ${order.orderNo}:`,
      sanitizeErrorMessage(err)
    );
    return null;
  }
}

/**
 * Background worker retry: picks up due failed/stale-pending email notifications when SMTP is configured.
 */
export async function retryPendingOrderEmails(): Promise<number> {
  const runtime = getEmailRuntimeStatus();
  if (!runtime.configured && !testTransportOverride) {
    return 0;
  }

  await ensureEmailNotificationsTable();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT order_id, event_type
     FROM email_notifications
     WHERE (
       status = 'failed'
       AND attempt_count < ?
       AND next_retry_at IS NOT NULL
       AND next_retry_at <= NOW()
     ) OR (
       status = 'pending'
       AND attempt_count < ?
       AND updated_at <= DATE_SUB(NOW(), INTERVAL 45 SECOND)
     )
     ORDER BY updated_at ASC
     LIMIT 10`,
    [MAX_AUTO_RETRY_ATTEMPTS, MAX_AUTO_RETRY_ATTEMPTS]
  );

  let sentCount = 0;
  for (const row of rows) {
    try {
      const res = await dispatchOrderEmail({
        orderId: Number(row.order_id),
        eventType: String(row.event_type) as OrderEmailEventType,
        forceResend: false,
      });
      if (res.sent && !res.skippedReplay) {
        sentCount += 1;
      }
    } catch {
      // Logged inside dispatchOrderEmail
    }
  }
  return sentCount;
}

/**
 * Admin manual resend for an existing paid/delivered order.
 */
export async function resendOrderEmailByOrderNo(input: {
  orderNo: string;
  admin: AuthUser;
  ipAddress?: string;
}): Promise<DispatchEmailResult> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, status FROM orders WHERE order_no = ? LIMIT 1`,
    [normalizedOrderNo]
  );
  const order = rows[0];
  if (!order) {
    throw new EmailServiceError(404, 'ORDER_NOT_FOUND', '订单不存在');
  }
  const status = String(order.status);
  if (status !== 'delivered' && status !== 'paid' && status !== 'refunded') {
    throw new EmailServiceError(
      409,
      'ORDER_NOT_PAID',
      '仅已支付或已发货订单支持发送订单通知邮件'
    );
  }

  const eventType: OrderEmailEventType =
    status === 'paid' ? 'order_paid_pending_fulfillment' : 'order_delivered';

  return dispatchOrderEmail({
    orderId: Number(order.id),
    eventType,
    forceResend: true,
    actor: input.admin,
    ipAddress: input.ipAddress,
  });
}

/**
 * Admin SMTP connectivity test email.
 */
export async function sendAdminTestEmail(input: {
  recipientEmail: string;
  admin: AuthUser;
  ipAddress?: string;
}): Promise<{ recipientEmail: string; messageId: string | null; message: string }> {
  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    throw new EmailServiceError(
      503,
      'SMTP_NOT_CONFIGURED',
      runtime.missingMessage ?? '未配置 SMTP 发信服务'
    );
  }

  const to = input.recipientEmail.trim().toLowerCase();
  const nowStr = formatDateTimeCn(new Date().toISOString());
  const siteBase = resolveEmailSiteUrl();
  const subject = '[淘淘快递员] SMTP 发信配置测试邮件';
  const text = `您好，这是一封来自 淘淘快递员 自动发卡中心的 SMTP 连通性测试邮件。\n官网地址：${siteBase}\n发送时间：${nowStr}\n如果收到此邮件，说明买家支付成功后将自动收到完整订单与卡密凭证邮件。`;
  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:16px;color:#1D1D1F;">
      <div style="font-size:12px;color:#0071E3;font-weight:600;letter-spacing:0.06em;">淘淘快递员 · SMTP TEST</div>
      <h2 style="margin:8px 0 10px;font-size:18px;font-weight:600;">SMTP 发信配置连通正常</h2>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.65;color:#424245;">
        这是一封来自后台管理系统的测试邮件。收到本邮件说明发信服务已就绪，后续买家完成支付宝付款后将自动把订单详情与卡密凭证发送至其下单填写的接收与核对邮箱。
      </p>
      <div style="font-size:12.5px;color:#6E6E73;margin-bottom:6px;">
        官网地址：<a href="${escapeHtml(siteBase)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(siteBase)}</a>
      </div>
      <div style="font-size:12px;color:#86868B;">发送时间：${escapeHtml(nowStr)}</div>
    </div>`;

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to,
      subject,
      text,
      html,
    });
    const messageId = typeof info?.messageId === 'string' ? info.messageId : null;
    await recordAuditLog({
      actorId: input.admin.id,
      actorUsername: input.admin.username,
      actorRole: input.admin.role,
      action: 'ADMIN_TEST_EMAIL_SENT',
      targetType: 'email',
      targetId: to,
      detail: { messageId },
      ipAddress: input.ipAddress,
    });
    return {
      recipientEmail: to,
      messageId,
      message: `测试邮件已成功发送至 ${to}`,
    };
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    throw new EmailServiceError(502, 'SMTP_SEND_FAILED', `测试邮件发送失败：${cleanErr}`);
  }
}

// ============================================================================
// Admin Restock Alert Email Configuration & Product Stockout Notifications
// ============================================================================

export type StockoutTriggerReason =
  | 'order_delivered'
  | 'late_pay_stock_shortage'
  | 'card_keys_voided'
  | 'admin_reissue'
  | 'admin_test';

export interface ProductStockoutEmailPayload {
  skuCode: string;
  productName: string;
  category: string;
  priceCents: number;
  stockCount: number;
  lockedCount: number;
  soldCount: number;
  triggerReason: StockoutTriggerReason;
  triggerOrderNo?: string | null;
  soldOutAt: string;
  siteUrl?: string;
}

/**
 * Parse and validate one or multiple (comma/semicolon separated) admin notification emails.
 * Empty input is valid and clears/disables stockout notifications.
 */
export function parseAdminEmailList(raw: string): {
  emails: string[];
  normalized: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { emails: [], normalized: '' };
  }

  const parts = trimmed
    .split(/[,;，；\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const addr of parts) {
    if (!EMAIL_ADDRESS_RE.test(addr) || addr.length > 160) {
      throw new EmailServiceError(
        400,
        'INVALID_ADMIN_EMAIL',
        `邮箱格式无效：${addr}（请输入合法邮箱，多个邮箱请用英文逗号分隔）`
      );
    }
    if (!seen.has(addr)) {
      seen.add(addr);
      unique.push(addr);
    }
  }

  if (unique.length > 5) {
    throw new EmailServiceError(
      400,
      'TOO_MANY_ADMIN_EMAILS',
      '管理员通知邮箱最多支持配置 5 个收件地址'
    );
  }

  const normalized = unique.join(', ');
  if (normalized.length > 320) {
    throw new EmailServiceError(
      400,
      'ADMIN_EMAIL_TOO_LONG',
      '管理员通知邮箱总长度不能超过 320 个字符'
    );
  }

  return { emails: unique, normalized };
}

function stockoutTriggerLabel(reason: string): string {
  switch (reason) {
    case 'order_delivered':
      return '订单支付并自动发货后售罄';
    case 'late_pay_stock_shortage':
      return '延迟支付成交后库存不足';
    case 'card_keys_voided':
      return '后台作废卡密后余量归零';
    case 'admin_reissue':
      return '售后补发卡密后库存归零';
    case 'admin_test':
      return '管理员后台测试触发';
    default:
      return reason;
  }
}

/**
 * Pure, testable email renderer for admin product-sold-out restock notifications.
 */
export function buildProductStockoutEmailContent(
  payload: ProductStockoutEmailPayload
): RenderedOrderEmail {
  const isTest = payload.triggerReason === 'admin_test';
  const subject = isTest
    ? `[淘淘快递员] 商品售罄补货提醒测试 - ${payload.productName} (${payload.skuCode})`
    : `[淘淘快递员] 商品售罄补货提醒 - ${payload.productName} (${payload.skuCode})`;

  const siteBase = resolveEmailSiteUrl(payload.siteUrl);
  const adminUrl = `${siteBase}/admin`;
  const unitPrice = formatYuanCents(payload.priceCents);
  const soldOutTime = formatDateTimeCn(payload.soldOutAt);
  const reasonText = stockoutTriggerLabel(payload.triggerReason);

  const textLines: string[] = [
    isTest
      ? '您好，这是一封来自 淘淘快递员 后台的「商品售罄补货提醒」测试邮件，说明您的管理员补货通知邮箱已生效：'
      : '您好，系统监测到以下在售商品卡密库存已售罄（可用余额为 0 张），请及时登录后台补货上架：',
    '',
    '========== 售罄商品信息 ==========',
    `商品名称：${payload.productName}`,
    `商品编码 SKU：${payload.skuCode}`,
    `商品分类：${payload.category}`,
    `商品单价：${unitPrice}`,
    `当前可售余额：${payload.stockCount} 张`,
    `预占待支付：${payload.lockedCount} 张`,
    `累计已售：${payload.soldCount} 张`,
    `触发原因：${reasonText}`,
    ...(payload.triggerOrderNo ? [`关联订单号：${payload.triggerOrderNo}`] : []),
    `触发时间：${soldOutTime}`,
    '',
    '========== 快速补货入口 ==========',
    `官网后台地址：${adminUrl}`,
    `请登录管理后台，通过「Excel 批量上传中心」或「商品与卡密配置」为该 SKU 补充新卡密。补货完成后系统将自动恢复在售状态并重新开启下一轮售罄监控。`,
  ];

  const rowStyle =
    'padding:9px 0;border-bottom:1px solid #F0F0F2;font-size:13.5px;vertical-align:top;';
  const labelStyle = `${rowStyle}color:#86868B;width:128px;`;
  const valStyle = `${rowStyle}color:#1D1D1F;font-weight:500;text-align:right;`;
  const monoValStyle = `${valStyle}font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#F5F5F7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;color:#1D1D1F;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:18px;overflow:hidden;box-shadow:0 6px 24px rgba(0,0,0,0.05);">
    <div style="padding:24px 28px 18px;border-bottom:1px solid #F0F0F2;">
      <div style="font-size:12px;letter-spacing:0.06em;color:#D70015;font-weight:600;">淘淘快递员 · 库存售罄补货告警</div>
      <h1 style="margin:8px 0 6px;font-size:21px;line-height:1.3;font-weight:600;color:#1D1D1F;">
        ${isTest ? '售罄补货提醒测试邮件' : '商品已售罄，请及时补货'}
      </h1>
      <p style="margin:0;font-size:13.5px;color:#6E6E73;line-height:1.6;">
        ${
          isTest
            ? '收到本测试邮件说明管理员补货通知邮箱配置正常，后续任意在售商品库存清零时系统将自动发信提醒。'
            : '系统监测到以下商品卡密可用余额已归零，前台下单入口已自动锁定，请尽快登录管理后台导入新卡密。'
        }
      </p>
    </div>

    <div style="padding:20px 28px 26px;">
      <div style="margin-bottom:16px;padding:12px 14px;background:#FDECEC;border:1px solid #F7C6CA;border-radius:12px;font-size:13.5px;color:#B00012;font-weight:500;">
        ${escapeHtml(payload.productName)}（<span style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(payload.skuCode)}</span>）当前可售余额：<strong>${payload.stockCount} 张</strong>
      </div>

      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
        <tr>
          <td style="${labelStyle}">商品名称</td>
          <td style="${valStyle}">${escapeHtml(payload.productName)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品编码 SKU</td>
          <td style="${monoValStyle}">${escapeHtml(payload.skuCode)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品分类</td>
          <td style="${valStyle}">${escapeHtml(payload.category)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品单价</td>
          <td style="${monoValStyle}">${escapeHtml(unitPrice)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">当前可售余额</td>
          <td style="${monoValStyle}color:#D70015;font-weight:600;">${payload.stockCount} 张</td>
        </tr>
        <tr>
          <td style="${labelStyle}">预占待支付 / 累计已售</td>
          <td style="${monoValStyle}">${payload.lockedCount} 张 / ${payload.soldCount} 张</td>
        </tr>
        <tr>
          <td style="${labelStyle}">触发原因</td>
          <td style="${valStyle}">${escapeHtml(reasonText)}</td>
        </tr>
        ${
          payload.triggerOrderNo
            ? `<tr>
          <td style="${labelStyle}">关联订单号</td>
          <td style="${monoValStyle}">${escapeHtml(payload.triggerOrderNo)}</td>
        </tr>`
            : ''
        }
        <tr>
          <td style="${labelStyle}border-bottom:none;">触发时间</td>
          <td style="${monoValStyle}border-bottom:none;">${escapeHtml(soldOutTime)}</td>
        </tr>
      </table>

      <div style="margin-top:24px;padding-top:18px;border-top:1px solid #F0F0F2;text-align:center;">
        <a href="${escapeHtml(adminUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px 22px;background:#0071E3;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13.5px;font-weight:500;">
          前往后台立即补货
        </a>
        <p style="margin:10px 0 0;font-size:12.5px;color:#6E6E73;line-height:1.6;">
          管理后台地址：<a href="${escapeHtml(adminUrl)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(adminUrl)}</a>
        </p>
        <p style="margin:8px 0 0;font-size:12px;color:#86868B;line-height:1.6;">
          同一售罄周期内每个商品仅发送一次补货提醒，补货恢复库存后自动重新开启监控。<br/>
          本邮件由系统自动发送，请勿直接回复。
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export async function ensureStockoutAlertTables(): Promise<void> {
  if (stockoutTablesEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key VARCHAR(64) NOT NULL,
      setting_value VARCHAR(500) NOT NULL DEFAULT '',
      updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (setting_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stockout_notifications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      product_id BIGINT UNSIGNED NOT NULL,
      sku_code VARCHAR(64) NOT NULL,
      product_name VARCHAR(160) NOT NULL,
      trigger_reason VARCHAR(64) NOT NULL DEFAULT 'order_delivered',
      trigger_order_no VARCHAR(40) NULL,
      recipient_email VARCHAR(320) NOT NULL DEFAULT '',
      subject VARCHAR(255) NOT NULL DEFAULT '',
      status ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
      active_cycle_flag TINYINT UNSIGNED NULL DEFAULT 1,
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      provider_message_id VARCHAR(255) NULL,
      last_error VARCHAR(500) NULL,
      next_retry_at DATETIME NULL,
      sent_at DATETIME NULL,
      resolved_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_stockout_prod_active_cycle (product_id, active_cycle_flag),
      KEY idx_stockout_status_retry (status, next_retry_at),
      KEY idx_stockout_created (created_at),
      CONSTRAINT fk_stockout_notif_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  stockoutTablesEnsured = true;
}

export async function getAdminRestockAlertSettings(): Promise<AdminRestockAlertSettingsDTO> {
  await ensureStockoutAlertTables();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT setting_value, updated_by, updated_at
     FROM system_settings
     WHERE setting_key = ?
     LIMIT 1`,
    [ADMIN_RESTOCK_EMAIL_SETTING_KEY]
  );
  const row = rows[0];
  const recipientEmail = row ? String(row.setting_value ?? '').trim() : '';
  return {
    recipientEmail,
    enabled: recipientEmail.length > 0,
    updatedBy: row?.updated_by ? String(row.updated_by) : null,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function updateAdminRestockAlertSettings(input: {
  recipientEmail: string;
  admin: AuthUser;
  ipAddress?: string;
}): Promise<{ settings: AdminRestockAlertSettingsDTO; message: string }> {
  await ensureStockoutAlertTables();
  const parsed = parseAdminEmailList(input.recipientEmail);

  await pool.query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE
       setting_value = VALUES(setting_value),
       updated_by = VALUES(updated_by)`,
    [ADMIN_RESTOCK_EMAIL_SETTING_KEY, parsed.normalized, input.admin.username]
  );

  await recordAuditLog({
    actorId: input.admin.id,
    actorUsername: input.admin.username,
    actorRole: input.admin.role,
    action: 'ADMIN_RESTOCK_EMAIL_UPDATED',
    targetType: 'system_setting',
    targetId: ADMIN_RESTOCK_EMAIL_SETTING_KEY,
    detail: {
      enabled: parsed.emails.length > 0,
      recipientEmail: parsed.normalized || null,
    },
    ipAddress: input.ipAddress,
  });

  const settings = await getAdminRestockAlertSettings();
  return {
    settings,
    message:
      parsed.emails.length > 0
        ? `已保存管理员通知邮箱（新订单付款成功 & 商品售罄补货共用）：${parsed.normalized}`
        : '已清空管理员通知邮箱，新订单付款通知与商品售罄补货邮件提醒已暂停',
  };
}

function mapStockoutNotifRow(row: RowDataPacket): StockoutNotificationRecordDTO {
  return {
    id: Number(row.id),
    productId: Number(row.product_id),
    skuCode: String(row.sku_code),
    productName: String(row.product_name),
    triggerReason: String(row.trigger_reason),
    triggerOrderNo: row.trigger_order_no ? String(row.trigger_order_no) : null,
    recipientEmail: String(row.recipient_email ?? ''),
    status: String(row.status) as EmailNotificationStatus,
    activeCycle: Number(row.active_cycle_flag ?? 0) === 1,
    attemptCount: Number(row.attempt_count ?? 0),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listRecentStockoutNotifications(
  limit = 20
): Promise<StockoutNotificationRecordDTO[]> {
  await ensureStockoutAlertTables();
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT *
     FROM stockout_notifications
     ORDER BY id DESC
     LIMIT ?`,
    [safeLimit]
  );
  return rows.map(mapStockoutNotifRow);
}

/**
 * Re-arm stockout notifications once a product has been restocked (stock_count > 0).
 */
export async function resolveStockoutAlertsForProducts(productIds: number[]): Promise<void> {
  if (productIds.length === 0) return;
  try {
    await ensureStockoutAlertTables();
    await pool.query(
      `UPDATE stockout_notifications
       SET active_cycle_flag = NULL,
           resolved_at = NOW()
       WHERE product_id IN (?) AND active_cycle_flag = 1`,
      [productIds]
    );
  } catch (err) {
    console.error(
      '[EmailService] Failed to resolve stockout alerts for restocked products:',
      sanitizeErrorMessage(err)
    );
  }
}

async function dispatchStockoutAlertById(alertId: number): Promise<boolean> {
  await ensureStockoutAlertTables();

  const [alertRows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM stockout_notifications WHERE id = ? LIMIT 1`,
    [alertId]
  );
  const alert = alertRows[0];
  if (!alert || alert.status === 'sent') {
    return alert?.status === 'sent';
  }

  const productId = Number(alert.product_id);
  const [prodRows] = await pool.query<RowDataPacket[]>(
    `SELECT p.id, p.sku_code, p.name, p.category, p.price_cents, p.stock_count, p.sold_count, p.status,
            COALESCE(SUM(CASE WHEN ck.status = 'locked' THEN 1 ELSE 0 END), 0) AS locked_count
     FROM products p
     LEFT JOIN card_keys ck ON ck.product_id = p.id
     WHERE p.id = ?
     GROUP BY p.id
     LIMIT 1`,
    [productId]
  );
  const prod = prodRows[0];
  if (!prod) return false;

  const settings = await getAdminRestockAlertSettings();
  if (!settings.enabled || !settings.recipientEmail) {
    const errMsg = '后台尚未手动设置管理员补货通知邮箱，已跳过售罄补货提醒发信。';
    await pool.query(
      `UPDATE stockout_notifications
       SET status = 'skipped_unconfigured',
           recipient_email = '',
           last_error = ?,
           next_retry_at = NULL
       WHERE id = ?`,
      [errMsg, alertId]
    );
    return false;
  }

  const rendered = buildProductStockoutEmailContent({
    skuCode: String(prod.sku_code),
    productName: String(prod.name),
    category: String(prod.category),
    priceCents: Number(prod.price_cents),
    stockCount: Number(prod.stock_count),
    lockedCount: Number(prod.locked_count ?? 0),
    soldCount: Number(prod.sold_count),
    triggerReason: String(alert.trigger_reason) as StockoutTriggerReason,
    triggerOrderNo: alert.trigger_order_no ? String(alert.trigger_order_no) : null,
    soldOutAt: new Date(alert.created_at).toISOString(),
    siteUrl: resolveEmailSiteUrl(),
  });

  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    const errMsg =
      runtime.missingMessage ?? '未配置 SMTP 发信服务，请在 .env 中填写 SMTP 参数。';
    await pool.query(
      `UPDATE stockout_notifications
       SET status = 'skipped_unconfigured',
           recipient_email = ?,
           subject = ?,
           last_error = ?,
           next_retry_at = NULL
       WHERE id = ?`,
      [settings.recipientEmail, rendered.subject, errMsg, alertId]
    );
    return false;
  }

  const nextAttempt = Number(alert.attempt_count ?? 0) + 1;
  await pool.query(
    `UPDATE stockout_notifications
     SET status = 'pending',
         recipient_email = ?,
         subject = ?,
         attempt_count = ?,
         next_retry_at = NULL
     WHERE id = ?`,
    [settings.recipientEmail, rendered.subject, nextAttempt, alertId]
  );

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to: settings.recipientEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });

    const messageId =
      typeof info?.messageId === 'string' ? info.messageId.slice(0, 250) : null;

    await pool.query(
      `UPDATE stockout_notifications
       SET status = 'sent',
           provider_message_id = ?,
           last_error = NULL,
           next_retry_at = NULL,
           sent_at = NOW()
       WHERE id = ?`,
      [messageId, alertId]
    );

    await recordAuditLog({
      actorId: null,
      actorUsername: 'system',
      actorRole: 'system',
      action: 'STOCKOUT_ALERT_EMAIL_SENT',
      targetType: 'product',
      targetId: String(prod.sku_code),
      detail: {
        productId,
        recipientEmail: settings.recipientEmail,
        triggerReason: String(alert.trigger_reason),
        triggerOrderNo: alert.trigger_order_no ? String(alert.trigger_order_no) : null,
        attempt: nextAttempt,
        messageId,
      },
    });
    return true;
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    const retryDelaySec =
      nextAttempt < MAX_AUTO_RETRY_ATTEMPTS
        ? RETRY_BACKOFF_SECONDS[Math.min(nextAttempt - 1, RETRY_BACKOFF_SECONDS.length - 1)]
        : null;

    await pool.query(
      `UPDATE stockout_notifications
       SET status = 'failed',
           last_error = ?,
           next_retry_at = ${retryDelaySec ? 'DATE_ADD(NOW(), INTERVAL ? SECOND)' : 'NULL'}
       WHERE id = ?`,
      retryDelaySec ? [cleanErr, retryDelaySec, alertId] : [cleanErr, alertId]
    );

    await recordAuditLog({
      actorId: null,
      actorUsername: 'system',
      actorRole: 'system',
      action: 'STOCKOUT_ALERT_EMAIL_FAILED',
      targetType: 'product',
      targetId: String(prod.sku_code),
      detail: {
        productId,
        recipientEmail: settings.recipientEmail,
        attempt: nextAttempt,
        error: cleanErr,
        willRetryInSec: retryDelaySec,
      },
    });
    return false;
  }
}

/**
 * Inspect whether an active product has just sold out (`stock_count = 0`).
 * Guaranteed idempotent per stockout cycle via `UNIQUE (product_id, active_cycle_flag)`.
 */
export async function scheduleProductStockoutEmailIfSoldOut(input: {
  productId: number;
  triggerReason: StockoutTriggerReason;
  triggerOrderNo?: string | null;
}): Promise<boolean> {
  try {
    await ensureStockoutAlertTables();

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, sku_code, name, stock_count, status
       FROM products
       WHERE id = ?
       LIMIT 1`,
      [input.productId]
    );
    const prod = rows[0];
    if (!prod || prod.status !== 'active' || Number(prod.stock_count) > 0) {
      return false;
    }

    const settings = await getAdminRestockAlertSettings();
    const runtime = getEmailRuntimeStatus();
    const readyToSend = settings.enabled && runtime.configured;
    const initialStatus: EmailNotificationStatus = readyToSend
      ? 'pending'
      : 'skipped_unconfigured';
    const initialErr = !settings.enabled
      ? '后台尚未手动设置管理员补货通知邮箱，已跳过售罄补货提醒发信。'
      : !runtime.configured
        ? (runtime.missingMessage ?? '未配置 SMTP 发信服务')
        : null;

    const subject = `[淘淘快递员] 商品售罄补货提醒 - ${String(prod.name)} (${String(prod.sku_code)})`;

    const [insertRes] = await pool.query<ResultSetHeader>(
      `INSERT IGNORE INTO stockout_notifications
        (product_id, sku_code, product_name, trigger_reason, trigger_order_no,
         recipient_email, subject, status, active_cycle_flag, attempt_count, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
      [
        Number(prod.id),
        String(prod.sku_code),
        String(prod.name),
        input.triggerReason,
        input.triggerOrderNo ?? null,
        settings.recipientEmail,
        subject,
        initialStatus,
        initialErr,
      ]
    );

    if (insertRes.affectedRows !== 1 || !insertRes.insertId) {
      // Already alerted during this active stockout cycle
      return false;
    }

    if (readyToSend || testTransportOverride) {
      const alertId = insertRes.insertId;
      void dispatchStockoutAlertById(alertId).catch((err) => {
        console.error(
          `[EmailService] Async stockout dispatch error for SKU ${String(prod.sku_code)}:`,
          sanitizeErrorMessage(err)
        );
      });
    }

    return true;
  } catch (err) {
    console.error(
      `[EmailService] Failed to schedule stockout alert for product #${input.productId}:`,
      sanitizeErrorMessage(err)
    );
    return false;
  }
}

/**
 * Background worker retry for transiently failed/stale-pending stockout restock alerts.
 */
export async function retryPendingStockoutEmails(): Promise<number> {
  const runtime = getEmailRuntimeStatus();
  if (!runtime.configured && !testTransportOverride) {
    return 0;
  }

  await ensureStockoutAlertTables();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id
     FROM stockout_notifications
     WHERE active_cycle_flag = 1
       AND (
         (status = 'failed' AND attempt_count < ? AND next_retry_at IS NOT NULL AND next_retry_at <= NOW())
         OR
         (status = 'pending' AND attempt_count < ? AND updated_at <= DATE_SUB(NOW(), INTERVAL 45 SECOND))
       )
     ORDER BY updated_at ASC
     LIMIT 10`,
    [MAX_AUTO_RETRY_ATTEMPTS, MAX_AUTO_RETRY_ATTEMPTS]
  );

  let sentCount = 0;
  for (const row of rows) {
    try {
      const ok = await dispatchStockoutAlertById(Number(row.id));
      if (ok) sentCount += 1;
    } catch {
      // Logged inside dispatchStockoutAlertById
    }
  }
  return sentCount;
}

/**
 * Send a sample stockout restock alert email to verify the manually configured admin email.
 */
export async function sendAdminRestockTestEmail(input: {
  recipientEmail?: string;
  admin: AuthUser;
  ipAddress?: string;
}): Promise<{ recipientEmail: string; messageId: string | null; message: string }> {
  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    throw new EmailServiceError(
      503,
      'SMTP_NOT_CONFIGURED',
      runtime.missingMessage ?? '未配置 SMTP 发信服务'
    );
  }

  let targetEmail = '';
  if (typeof input.recipientEmail === 'string' && input.recipientEmail.trim().length > 0) {
    const parsed = parseAdminEmailList(input.recipientEmail);
    targetEmail = parsed.normalized;
  } else {
    const settings = await getAdminRestockAlertSettings();
    targetEmail = settings.recipientEmail;
  }

  if (!targetEmail) {
    throw new EmailServiceError(
      400,
      'ADMIN_RESTOCK_EMAIL_MISSING',
      '请先输入并保存管理员补货通知邮箱，再发送测试补货提醒'
    );
  }

  const rendered = buildProductStockoutEmailContent({
    skuCode: 'DEMO-SKU-TEST',
    productName: '示例卡密商品（售罄补货提醒测试）',
    category: '系统测试',
    priceCents: 990,
    stockCount: 0,
    lockedCount: 0,
    soldCount: 18,
    triggerReason: 'admin_test',
    triggerOrderNo: null,
    soldOutAt: new Date().toISOString(),
    siteUrl: resolveEmailSiteUrl(),
  });

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to: targetEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    const messageId = typeof info?.messageId === 'string' ? info.messageId : null;
    await recordAuditLog({
      actorId: input.admin.id,
      actorUsername: input.admin.username,
      actorRole: input.admin.role,
      action: 'ADMIN_RESTOCK_TEST_EMAIL_SENT',
      targetType: 'email',
      targetId: targetEmail,
      detail: { messageId },
      ipAddress: input.ipAddress,
    });
    return {
      recipientEmail: targetEmail,
      messageId,
      message: `测试提醒邮件已成功发送至 ${targetEmail}`,
    };
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    throw new EmailServiceError(502, 'SMTP_SEND_FAILED', `测试提醒邮件发送失败：${cleanErr}`);
  }
}

// ============================================================================
// Admin Order Paid Notifications (shares `admin_restock_email` setting)
// ============================================================================

export interface AdminOrderPaidEmailPayload {
  orderNo: string;
  alipayTradeNo: string | null;
  buyerUsername: string | null;
  buyerEmail: string;
  productName: string;
  skuCode: string;
  productType?: 'card_key' | 'account';
  unitPriceCents: number;
  quantity: number;
  totalAmountCents: number;
  remainingStockCount: number | null;
  deliveredKeyMasks: string[];
  paidAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  eventType: OrderEmailEventType;
  siteUrl?: string;
}

/**
 * Pure, testable email renderer notifying admin(s) whenever a buyer order is paid.
 * Shares the same admin recipient email configured for product stockout restock alerts.
 */
export function buildAdminOrderPaidEmailContent(
  payload: AdminOrderPaidEmailPayload
): RenderedOrderEmail {
  const isDelivered = payload.eventType === 'order_delivered';
  const isAccount = payload.productType === 'account';
  const unitLabel = isAccount ? '个' : '张';
  const typeLabel = isAccount ? '成品号' : '卡密';
  const unitPrice = formatYuanCents(payload.unitPriceCents);
  const totalAmount = formatYuanCents(payload.totalAmountCents);
  const paidTime = formatDateTimeCn(payload.paidAt);
  const deliveredTime = formatDateTimeCn(payload.deliveredAt);
  const buyerLabel = payload.buyerUsername?.trim() || '游客买家';
  const siteBase = resolveEmailSiteUrl(payload.siteUrl);
  const adminUrl = `${siteBase}/admin`;

  const subject = isDelivered
    ? `[淘淘快递员] 新订单付款成功通知 - ${payload.orderNo} (${totalAmount})`
    : `[淘淘快递员] 订单已付款待人工补发/退款 - ${payload.orderNo} (${totalAmount})`;

  const stockText =
    payload.remainingStockCount !== null
      ? `${payload.remainingStockCount} ${unitLabel}${payload.remainingStockCount === 0 ? '（已售罄）' : ''}`
      : '—';

  const textLines: string[] = [
    isDelivered
      ? '您好，平台刚有一笔新订单完成支付宝付款并已自动发货，以下是订单成交明细：'
      : '您好，平台收到一笔延迟支付订单的支付宝付款，但因库存不足未能自动发货，请尽快登录后台人工补发或处理退款：',
    '',
    '========== 新订单成交信息 ==========',
    `商户订单号：${payload.orderNo}`,
    `支付宝交易号：${payload.alipayTradeNo ?? '—'}`,
    `下单买家：${buyerLabel}`,
    `买家联系邮箱：${payload.buyerEmail}`,
    `商品名称：${payload.productName}（${typeLabel}）`,
    `商品编码 SKU：${payload.skuCode}`,
    `购买数量：${payload.quantity} ${unitLabel}`,
    `商品单价：${unitPrice}`,
    `实付金额：${totalAmount}（支付宝 Alipay）`,
    `发货状态：${isDelivered ? '已自动发货' : '已付款 · 待人工补发/退款'}`,
    `当前剩余库存：${stockText}`,
    `支付时间：${paidTime}`,
  ];

  if (isDelivered) {
    textLines.push(`发货时间：${deliveredTime}`);
    if (payload.deliveredKeyMasks.length > 0) {
      textLines.push(
        `已发凭证（脱敏，共 ${payload.deliveredKeyMasks.length} ${unitLabel}）：${payload.deliveredKeyMasks.join(', ')}`
      );
    }
  }

  textLines.push(
    '',
    '========== 后台管理入口 ==========',
    `管理后台地址：${adminUrl}`,
    '本邮件与商品售罄补货提醒共用后台设置的管理员通知邮箱，由系统自动发出，请勿直接回复。'
  );

  const rowStyle =
    'padding:9px 0;border-bottom:1px solid #F0F0F2;font-size:13.5px;vertical-align:top;';
  const labelStyle = `${rowStyle}color:#86868B;width:128px;`;
  const valStyle = `${rowStyle}color:#1D1D1F;font-weight:500;text-align:right;`;
  const monoValStyle = `${valStyle}font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;`;

  const bannerHtml = isDelivered
    ? `<div style="margin-bottom:16px;padding:12px 14px;background:#EFFAF3;border:1px solid #B7E4C7;border-radius:12px;font-size:13.5px;color:#146C2E;font-weight:500;">
        实收 <strong>${escapeHtml(totalAmount)}</strong> · ${escapeHtml(payload.productName)} × ${payload.quantity} ${unitLabel}（已完成自动发货）
      </div>`
    : `<div style="margin-bottom:16px;padding:12px 14px;background:#FFF8EB;border:1px solid #F5D48A;border-radius:12px;font-size:13.5px;color:#7A4F01;font-weight:500;">
        已收款 <strong>${escapeHtml(totalAmount)}</strong>，但因库存不足未能自动发货，请尽快登录后台人工补发或退款！
      </div>`;

  const masksHtml =
    isDelivered && payload.deliveredKeyMasks.length > 0
      ? `<tr>
          <td style="${labelStyle}">已发凭证（脱敏）</td>
          <td style="${monoValStyle}font-size:12.5px;">${escapeHtml(payload.deliveredKeyMasks.join(', '))}</td>
        </tr>`
      : '';

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#F5F5F7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;color:#1D1D1F;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:18px;overflow:hidden;box-shadow:0 6px 24px rgba(0,0,0,0.05);">
    <div style="padding:24px 28px 18px;border-bottom:1px solid #F0F0F2;">
      <div style="font-size:12px;letter-spacing:0.06em;color:${isDelivered ? '#0071E3' : '#C87900'};font-weight:600;">淘淘快递员 · 管理员订单通知</div>
      <h1 style="margin:8px 0 6px;font-size:21px;line-height:1.3;font-weight:600;color:#1D1D1F;">
        ${isDelivered ? '新订单付款成功，已自动发货' : '订单已付款，请尽快人工处理'}
      </h1>
      <p style="margin:0;font-size:13.5px;color:#6E6E73;line-height:1.6;">
        ${
          isDelivered
            ? '买家已完成支付宝付款并通过服务端核验，以下为该笔订单的成交与库存摘要。'
            : '系统核验到该订单支付宝付款成功，但因预占超时后库存不足未能自动发卡，请及时跟进处理。'
        }
      </p>
    </div>

    <div style="padding:20px 28px 26px;">
      ${bannerHtml}

      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
        <tr>
          <td style="${labelStyle}">商户订单号</td>
          <td style="${monoValStyle}">${escapeHtml(payload.orderNo)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">支付宝交易号</td>
          <td style="${monoValStyle}">${escapeHtml(payload.alipayTradeNo ?? '—')}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">下单买家</td>
          <td style="${valStyle}">${escapeHtml(buyerLabel)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">买家联系邮箱</td>
          <td style="${monoValStyle}">${escapeHtml(payload.buyerEmail)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品名称</td>
          <td style="${valStyle}">${escapeHtml(payload.productName)}（${escapeHtml(typeLabel)}）</td>
        </tr>
        <tr>
          <td style="${labelStyle}">商品编码 SKU</td>
          <td style="${monoValStyle}">${escapeHtml(payload.skuCode)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">单价 × 数量</td>
          <td style="${monoValStyle}">${escapeHtml(unitPrice)} × ${payload.quantity} ${unitLabel}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">实付总额</td>
          <td style="${monoValStyle}font-size:15px;color:#0071E3;">${escapeHtml(totalAmount)}（支付宝）</td>
        </tr>
        <tr>
          <td style="${labelStyle}">当前剩余库存</td>
          <td style="${monoValStyle}${payload.remainingStockCount === 0 ? 'color:#D70015;font-weight:600;' : ''}">${escapeHtml(stockText)}</td>
        </tr>
        ${masksHtml}
        <tr>
          <td style="${labelStyle}${!isDelivered ? 'border-bottom:none;' : ''}">支付时间</td>
          <td style="${monoValStyle}${!isDelivered ? 'border-bottom:none;' : ''}">${escapeHtml(paidTime)}</td>
        </tr>
        ${
          isDelivered
            ? `<tr>
          <td style="${labelStyle}border-bottom:none;">发货时间</td>
          <td style="${monoValStyle}border-bottom:none;">${escapeHtml(deliveredTime)}</td>
        </tr>`
            : ''
        }
      </table>

      <div style="margin-top:24px;padding-top:18px;border-top:1px solid #F0F0F2;text-align:center;">
        <a href="${escapeHtml(adminUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px 22px;background:#0071E3;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13.5px;font-weight:500;">
          前往管理后台查看订单
        </a>
        <p style="margin:10px 0 0;font-size:12.5px;color:#6E6E73;line-height:1.6;">
          管理后台地址：<a href="${escapeHtml(adminUrl)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(adminUrl)}</a>
        </p>
        <p style="margin:8px 0 0;font-size:12px;color:#86868B;line-height:1.6;">
          本通知与商品售罄补货提醒共用后台设置的管理员通知邮箱。<br/>
          本邮件由系统自动发送，请勿直接回复。
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export async function ensureAdminOrderNotificationsTable(): Promise<void> {
  if (adminOrderTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_order_notifications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      order_no VARCHAR(40) NOT NULL,
      event_type ENUM('order_delivered', 'order_paid_pending_fulfillment') NOT NULL DEFAULT 'order_delivered',
      sku_code VARCHAR(64) NOT NULL DEFAULT '',
      product_name VARCHAR(160) NOT NULL DEFAULT '',
      quantity INT UNSIGNED NOT NULL DEFAULT 1,
      total_amount_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
      buyer_email VARCHAR(160) NOT NULL DEFAULT '',
      recipient_email VARCHAR(320) NOT NULL DEFAULT '',
      subject VARCHAR(255) NOT NULL DEFAULT '',
      status ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      provider_message_id VARCHAR(255) NULL,
      last_error VARCHAR(500) NULL,
      next_retry_at DATETIME NULL,
      sent_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_admin_order_notif_order_event (order_id, event_type),
      KEY idx_admin_order_notif_status_retry (status, next_retry_at),
      KEY idx_admin_order_notif_created (created_at),
      CONSTRAINT fk_admin_order_notif_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  adminOrderTableEnsured = true;
}

function mapAdminOrderNotifRow(row: RowDataPacket): AdminOrderNotificationRecordDTO {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    orderNo: String(row.order_no),
    eventType:
      row.event_type === 'order_paid_pending_fulfillment'
        ? 'order_paid_pending_fulfillment'
        : 'order_delivered',
    skuCode: String(row.sku_code ?? ''),
    productName: String(row.product_name ?? ''),
    quantity: Number(row.quantity ?? 1),
    totalAmountCents: Number(row.total_amount_cents ?? 0),
    buyerEmail: String(row.buyer_email ?? ''),
    recipientEmail: String(row.recipient_email ?? ''),
    status: String(row.status) as EmailNotificationStatus,
    attemptCount: Number(row.attempt_count ?? 0),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listRecentAdminOrderNotifications(
  limit = 20
): Promise<AdminOrderNotificationRecordDTO[]> {
  await ensureAdminOrderNotificationsTable();
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT *
     FROM admin_order_notifications
     ORDER BY id DESC
     LIMIT ?`,
    [safeLimit]
  );
  return rows.map(mapAdminOrderNotifRow);
}

async function dispatchAdminOrderNotificationById(alertId: number): Promise<boolean> {
  await ensureAdminOrderNotificationsTable();

  const [alertRows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM admin_order_notifications WHERE id = ? LIMIT 1`,
    [alertId]
  );
  const alert = alertRows[0];
  if (!alert || alert.status === 'sent') {
    return alert?.status === 'sent';
  }

  const orderId = Number(alert.order_id);
  const eventType: OrderEmailEventType =
    alert.event_type === 'order_paid_pending_fulfillment'
      ? 'order_paid_pending_fulfillment'
      : 'order_delivered';

  const [orderRows] = await pool.query<RowDataPacket[]>(
    `SELECT o.*, p.stock_count AS remaining_stock_count
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = ?
     LIMIT 1`,
    [orderId]
  );
  const orderRow = orderRows[0];
  if (!orderRow) return false;

  const settings = await getAdminRestockAlertSettings();
  if (!settings.enabled || !settings.recipientEmail) {
    const errMsg = '后台尚未手动设置管理员通知邮箱，已跳过新订单付款管理员提醒发信。';
    await pool.query(
      `UPDATE admin_order_notifications
       SET status = 'skipped_unconfigured',
           recipient_email = '',
           last_error = ?,
           next_retry_at = NULL
       WHERE id = ?`,
      [errMsg, alertId]
    );
    return false;
  }

  let deliveredKeyMasks: string[] = [];
  if (eventType === 'order_delivered') {
    const [keyRows] = await pool.query<RowDataPacket[]>(
      `SELECT ck.key_mask
       FROM order_items oi
       INNER JOIN card_keys ck ON ck.id = oi.card_key_id
       WHERE oi.order_id = ?
       ORDER BY oi.id ASC`,
      [orderId]
    );
    deliveredKeyMasks = keyRows.map((k) => String(k.key_mask));
  }

  const rendered = buildAdminOrderPaidEmailContent({
    orderNo: String(orderRow.order_no),
    alipayTradeNo: orderRow.payment_trade_no ? String(orderRow.payment_trade_no) : null,
    buyerUsername: orderRow.buyer_username_snapshot ? String(orderRow.buyer_username_snapshot) : null,
    buyerEmail: String(orderRow.contact_email),
    productName: String(orderRow.product_name_snapshot),
    skuCode: String(orderRow.sku_code_snapshot),
    productType: orderRow.product_type === 'account' ? 'account' : 'card_key',
    unitPriceCents: Number(orderRow.unit_price_cents),
    quantity: Number(orderRow.quantity),
    totalAmountCents: Number(orderRow.total_amount_cents),
    remainingStockCount:
      orderRow.remaining_stock_count !== null && orderRow.remaining_stock_count !== undefined
        ? Number(orderRow.remaining_stock_count)
        : null,
    deliveredKeyMasks,
    paidAt: orderRow.paid_at ? new Date(orderRow.paid_at).toISOString() : null,
    deliveredAt: orderRow.delivered_at ? new Date(orderRow.delivered_at).toISOString() : null,
    createdAt: new Date(orderRow.created_at).toISOString(),
    eventType,
    siteUrl: resolveEmailSiteUrl(),
  });

  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    const errMsg =
      runtime.missingMessage ?? '未配置 SMTP 发信服务，请在 .env 中填写 SMTP 参数。';
    await pool.query(
      `UPDATE admin_order_notifications
       SET status = 'skipped_unconfigured',
           recipient_email = ?,
           subject = ?,
           last_error = ?,
           next_retry_at = NULL
       WHERE id = ?`,
      [settings.recipientEmail, rendered.subject, errMsg, alertId]
    );
    return false;
  }

  const nextAttempt = Number(alert.attempt_count ?? 0) + 1;
  await pool.query(
    `UPDATE admin_order_notifications
     SET status = 'pending',
         recipient_email = ?,
         subject = ?,
         attempt_count = ?,
         next_retry_at = NULL
     WHERE id = ?`,
    [settings.recipientEmail, rendered.subject, nextAttempt, alertId]
  );

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to: settings.recipientEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });

    const messageId =
      typeof info?.messageId === 'string' ? info.messageId.slice(0, 250) : null;

    await pool.query(
      `UPDATE admin_order_notifications
       SET status = 'sent',
           provider_message_id = ?,
           last_error = NULL,
           next_retry_at = NULL,
           sent_at = NOW()
       WHERE id = ?`,
      [messageId, alertId]
    );

    await recordAuditLog({
      actorId: null,
      actorUsername: 'system',
      actorRole: 'system',
      action: 'ADMIN_ORDER_PAID_EMAIL_SENT',
      targetType: 'order',
      targetId: String(orderRow.order_no),
      detail: {
        orderId,
        recipientEmail: settings.recipientEmail,
        eventType,
        attempt: nextAttempt,
        messageId,
      },
    });
    return true;
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    const retryDelaySec =
      nextAttempt < MAX_AUTO_RETRY_ATTEMPTS
        ? RETRY_BACKOFF_SECONDS[Math.min(nextAttempt - 1, RETRY_BACKOFF_SECONDS.length - 1)]
        : null;

    await pool.query(
      `UPDATE admin_order_notifications
       SET status = 'failed',
           last_error = ?,
           next_retry_at = ${retryDelaySec ? 'DATE_ADD(NOW(), INTERVAL ? SECOND)' : 'NULL'}
       WHERE id = ?`,
      retryDelaySec ? [cleanErr, retryDelaySec, alertId] : [cleanErr, alertId]
    );

    await recordAuditLog({
      actorId: null,
      actorUsername: 'system',
      actorRole: 'system',
      action: 'ADMIN_ORDER_PAID_EMAIL_FAILED',
      targetType: 'order',
      targetId: String(orderRow.order_no),
      detail: {
        orderId,
        recipientEmail: settings.recipientEmail,
        eventType,
        attempt: nextAttempt,
        error: cleanErr,
        willRetryInSec: retryDelaySec,
      },
    });
    return false;
  }
}

/**
 * Post-payment admin notification hook: shares the admin notification email (`admin_restock_email`).
 * Idempotent per (order_id, event_type) and dispatched asynchronously so payment latency is unaffected.
 */
export async function scheduleAdminOrderPaidEmail(
  order: OrderDTO,
  eventType: OrderEmailEventType = 'order_delivered'
): Promise<boolean> {
  try {
    await ensureAdminOrderNotificationsTable();

    const settings = await getAdminRestockAlertSettings();
    const runtime = getEmailRuntimeStatus();
    const readyToSend = settings.enabled && runtime.configured;
    const initialStatus: EmailNotificationStatus = readyToSend
      ? 'pending'
      : 'skipped_unconfigured';
    const initialErr = !settings.enabled
      ? '后台尚未手动设置管理员通知邮箱，已跳过新订单付款管理员提醒发信。'
      : !runtime.configured
        ? (runtime.missingMessage ?? '未配置 SMTP 发信服务')
        : null;

    const totalAmount = formatYuanCents(order.totalAmountCents);
    const subject =
      eventType === 'order_delivered'
        ? `[淘淘快递员] 新订单付款成功通知 - ${order.orderNo} (${totalAmount})`
        : `[淘淘快递员] 订单已付款待人工补发/退款 - ${order.orderNo} (${totalAmount})`;

    const [insertRes] = await pool.query<ResultSetHeader>(
      `INSERT IGNORE INTO admin_order_notifications
        (order_id, order_no, event_type, sku_code, product_name, quantity, total_amount_cents,
         buyer_email, recipient_email, subject, status, attempt_count, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        order.id,
        order.orderNo,
        eventType,
        order.skuCode,
        order.productName,
        order.quantity,
        order.totalAmountCents,
        order.contactEmail,
        settings.recipientEmail,
        subject,
        initialStatus,
        initialErr,
      ]
    );

    if (insertRes.affectedRows !== 1 || !insertRes.insertId) {
      return false;
    }

    if (readyToSend || testTransportOverride) {
      const alertId = insertRes.insertId;
      void dispatchAdminOrderNotificationById(alertId).catch((err) => {
        console.error(
          `[EmailService] Async admin order-paid dispatch error for order ${order.orderNo}:`,
          sanitizeErrorMessage(err)
        );
      });
    }

    return true;
  } catch (err) {
    console.error(
      `[EmailService] Failed to schedule admin order-paid email for order ${order.orderNo}:`,
      sanitizeErrorMessage(err)
    );
    return false;
  }
}

/**
 * Background worker retry for transiently failed/stale-pending admin order-paid notifications.
 */
export async function retryPendingAdminOrderEmails(): Promise<number> {
  const runtime = getEmailRuntimeStatus();
  if (!runtime.configured && !testTransportOverride) {
    return 0;
  }

  await ensureAdminOrderNotificationsTable();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id
     FROM admin_order_notifications
     WHERE (
       status = 'failed'
       AND attempt_count < ?
       AND next_retry_at IS NOT NULL
       AND next_retry_at <= NOW()
     ) OR (
       status = 'pending'
       AND attempt_count < ?
       AND updated_at <= DATE_SUB(NOW(), INTERVAL 45 SECOND)
     )
     ORDER BY updated_at ASC
     LIMIT 10`,
    [MAX_AUTO_RETRY_ATTEMPTS, MAX_AUTO_RETRY_ATTEMPTS]
  );

  let sentCount = 0;
  for (const row of rows) {
    try {
      const ok = await dispatchAdminOrderNotificationById(Number(row.id));
      if (ok) sentCount += 1;
    } catch {
      // Logged inside dispatchAdminOrderNotificationById
    }
  }
  return sentCount;
}

export interface AuthVerificationEmailPayload {
  email: string;
  code: string;
  purpose: EmailVerificationPurpose;
  expiresInMinutes: number;
  requestedAt: string;
  clientIp?: string | null;
  siteUrl?: string;
}

/**
 * Pure, testable email renderer for buyer registration & email-code login verification OTPs.
 */
export function buildAuthVerificationEmailContent(
  payload: AuthVerificationEmailPayload
): RenderedOrderEmail {
  const isRegister = payload.purpose === 'register';
  const isReset = payload.purpose === 'reset_password';
  const actionLabel = isRegister ? '账号注册' : isReset ? '密码重置' : '邮箱验证码登录';
  const subject = isRegister
    ? '[淘淘快递员] 账号注册邮箱验证码'
    : isReset
      ? '[淘淘快递员] 账号密码重置邮箱验证码'
      : '[淘淘快递员] 账号登录邮箱验证码';

  const siteBase = resolveEmailSiteUrl(payload.siteUrl);
  const requestedTime = formatDateTimeCn(payload.requestedAt);
  const cleanIp = payload.clientIp?.trim() || null;

  const textLines: string[] = [
    `您好，您正在 淘淘快递员 进行「${actionLabel}」操作，请使用以下 6 位邮箱验证码完成身份校验：`,
    '',
    '========== 邮箱验证码 ==========',
    `验证码：${payload.code}`,
    `有效期：${payload.expiresInMinutes} 分钟（仅限本次${actionLabel}单次使用）`,
    `目标邮箱：${payload.email}`,
    `请求时间：${requestedTime}`,
    ...(cleanIp ? [`请求来源 IP：${cleanIp}`] : []),
    '',
    '安全提示：请勿将验证码泄露给任何人。如非本人操作，请直接忽略本邮件。',
    `官网地址：${siteBase}`,
  ];

  const rowStyle =
    'padding:8px 0;border-bottom:1px solid #F0F0F2;font-size:13px;vertical-align:top;';
  const labelStyle = `${rowStyle}color:#86868B;width:116px;`;
  const monoValStyle = `${rowStyle}color:#1D1D1F;font-weight:500;text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#F5F5F7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;color:#1D1D1F;">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:18px;overflow:hidden;box-shadow:0 6px 24px rgba(0,0,0,0.05);">
    <div style="padding:24px 28px 18px;border-bottom:1px solid #F0F0F2;">
      <div style="font-size:12px;letter-spacing:0.06em;color:#0071E3;font-weight:600;">淘淘快递员 · 账号安全验证</div>
      <h1 style="margin:8px 0 6px;font-size:20px;line-height:1.3;font-weight:600;color:#1D1D1F;">
        ${isRegister ? '验证您的邮箱以完成账号注册' : isReset ? '验证您的邮箱以重置登录密码' : '您的邮箱登录验证码'}
      </h1>
      <p style="margin:0;font-size:13.5px;color:#6E6E73;line-height:1.6;">
        ${
          isRegister
            ? '为防止批量创建垃圾账号并保障订单发卡安全，请输入下方验证码完成买家账号注册。'
            : isReset
              ? '您正在重置淘淘快递员账号的登录密码，请输入以下 6 位一次性验证码确认操作。'
              : '您正在使用邮箱验证码登录淘淘快递员账号，请在页面中输入以下一次性验证码。'
        }
      </p>
    </div>

    <div style="padding:22px 28px 26px;">
      <div style="background:#F5F5F7;border:1px solid #E5E5EA;border-radius:14px;padding:18px 16px;text-align:center;">
        <div style="font-size:12px;color:#6E6E73;margin-bottom:8px;">一次性 6 位数字验证码（${payload.expiresInMinutes} 分钟内有效）</div>
        <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:#0071E3;padding-left:8px;">
          ${escapeHtml(payload.code)}
        </div>
      </div>

      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:18px;">
        <tr>
          <td style="${labelStyle}">验证场景</td>
          <td style="${rowStyle}color:#1D1D1F;font-weight:500;text-align:right;">${escapeHtml(actionLabel)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}">接收邮箱</td>
          <td style="${monoValStyle}">${escapeHtml(payload.email)}</td>
        </tr>
        <tr>
          <td style="${labelStyle}${cleanIp ? '' : 'border-bottom:none;'}">请求时间</td>
          <td style="${monoValStyle}${cleanIp ? '' : 'border-bottom:none;'}">${escapeHtml(requestedTime)}</td>
        </tr>
        ${
          cleanIp
            ? `<tr>
          <td style="${labelStyle}border-bottom:none;">请求来源 IP</td>
          <td style="${monoValStyle}border-bottom:none;">${escapeHtml(cleanIp)}</td>
        </tr>`
            : ''
        }
      </table>

      <div style="margin-top:20px;padding-top:16px;border-top:1px solid #F0F0F2;text-align:center;">
        <p style="margin:0;font-size:12px;color:#86868B;line-height:1.65;">
          验证码仅限本次操作单次有效，切勿向他人透露。如非本人发起，请直接忽略本邮件。<br/>
          官网地址：<a href="${escapeHtml(siteBase)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(siteBase)}</a>
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

/**
 * Synchronously dispatches an auth verification OTP email via configured SMTP transport.
 */
export async function sendAuthVerificationEmail(
  payload: AuthVerificationEmailPayload
): Promise<{ messageId: string | null }> {
  const transportBundle = getOrCreateTransport();
  if (!transportBundle) {
    const runtime = getEmailRuntimeStatus();
    throw new EmailServiceError(
      503,
      'EMAIL_SERVICE_UNCONFIGURED',
      runtime.missingMessage ?? '系统尚未配置 SMTP 发信服务，暂无法发送邮箱验证码，请联系管理员。'
    );
  }

  const rendered = buildAuthVerificationEmailContent(payload);

  try {
    const info = await transportBundle.transporter.sendMail({
      from: transportBundle.fromHeader,
      to: payload.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    const messageId =
      typeof info?.messageId === 'string' ? info.messageId.slice(0, 250) : null;
    return { messageId };
  } catch (err) {
    throw new EmailServiceError(
      502,
      'EMAIL_SEND_FAILED',
      `验证码邮件发送失败：${sanitizeErrorMessage(err)}`
    );
  }
}

/**
 * Notify waiting buyers who subscribed to restock alerts when a sold-out product comes back in stock.
 */
export async function sendBuyerRestockBackInStockEmails(productIds: number[]): Promise<number> {
  if (productIds.length === 0) return 0;
  const transportBundle = getOrCreateTransport();
  if (!transportBundle) return 0;

  await ensureMarketingSchema();

  const [subs] = await pool.query<RowDataPacket[]>(
    `SELECT rs.id, rs.email, p.id AS product_id, p.sku_code, p.name AS product_name,
            p.price_cents, p.stock_count, p.product_type
     FROM restock_subscriptions rs
     INNER JOIN products p ON p.id = rs.product_id
     WHERE rs.product_id IN (?) AND rs.status = 'pending' AND p.status = 'active' AND p.stock_count > 0
     ORDER BY rs.id ASC
     LIMIT 100`,
    [productIds]
  );

  if (subs.length === 0) return 0;

  const siteBase = resolveEmailSiteUrl();
  let notifiedCount = 0;

  for (const sub of subs) {
    const subId = Number(sub.id);
    const to = String(sub.email);
    const productName = String(sub.product_name);
    const skuCode = String(sub.sku_code);
    const stockCount = Number(sub.stock_count);
    const priceText = formatYuanCents(Number(sub.price_cents));
    const unit = sub.product_type === 'account' ? '个' : '张';

    // Atomically claim row before sending so concurrent broadcasts never double-send
    const [claim] = await pool.query<ResultSetHeader>(
      `UPDATE restock_subscriptions SET status = 'notified', notified_at = NOW() WHERE id = ? AND status = 'pending'`,
      [subId]
    );
    if (claim.affectedRows !== 1) continue;

    const subject = `[淘淘快递员] 到货通知：${productName} 已补货（余 ${stockCount} ${unit}）`;
    const text = [
      `您好！您关注的商品「${productName}」（${skuCode}）已重新补货上架。`,
      `当前单价：${priceText}`,
      `当前可售库存：${stockCount} ${unit}`,
      `立即前往选购：${siteBase}`,
    ].join('\n');
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif;max-width:540px;margin:0 auto;padding:24px;background:#FFFFFF;border:1px solid #E5E5EA;border-radius:16px;color:#1D1D1F;">
        <div style="font-size:12px;color:#0071E3;font-weight:600;letter-spacing:0.06em;">淘淘快递员 · 到货提醒</div>
        <h2 style="margin:8px 0 10px;font-size:18px;font-weight:600;">${escapeHtml(productName)} 已补货上架</h2>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#424245;">
          您此前登记关注的商品现已恢复现货，支持支付宝付款后秒级自动发货。
        </p>
        <div style="background:#F5F5F7;border:1px solid #E5E5EA;border-radius:12px;padding:12px 14px;font-size:13.5px;line-height:1.8;">
          <div>SKU 编码：<strong>${escapeHtml(skuCode)}</strong></div>
          <div>当前单价：<strong>${escapeHtml(priceText)}</strong></div>
          <div>当前可售：<strong>${stockCount} ${unit}</strong></div>
        </div>
        <div style="margin-top:16px;">
          <a href="${escapeHtml(siteBase)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px 20px;border-radius:10px;background:#0071E3;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;">立即前往选购</a>
        </div>
      </div>`;

    try {
      await transportBundle.transporter.sendMail({
        from: transportBundle.fromHeader,
        to,
        subject,
        text,
        html,
      });
      notifiedCount += 1;
    } catch (err) {
      console.warn(
        `[RestockNotify] Failed sending back-in-stock email to ${to}:`,
        sanitizeErrorMessage(err)
      );
    }
  }

  return notifiedCount;
}
