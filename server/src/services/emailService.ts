import nodemailer, { type Transporter } from 'nodemailer';
import type { RowDataPacket } from 'mysql2/promise';
import type {
  AuthUser,
  DeliveredKeyItem,
  EmailNotificationStatus,
  EmailRuntimeStatusDTO,
  OrderDTO,
  OrderEmailNotificationDTO,
} from '../../../shared/types.js';
import {
  CARD_KEY_USAGE_URL,
  DEFAULT_EMAIL_SITE_URL,
  env,
} from '../config/env.js';
import { pool } from '../db/pool.js';
import { decryptCardKey } from '../security/crypto.js';
import { recordAuditLog } from './authService.js';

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
  totalAmountCents: number;
  paidAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  deliveredKeys: DeliveredKeyItem[];
  eventType: OrderEmailEventType;
  siteUrl?: string;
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

let cachedTransport: Transporter | null = null;
let cachedTransportSignature = '';
let testTransportOverride: Transporter | null = null;
let tableEnsured = false;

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
  const subject = isDelivered
    ? `[淘淘快递员] 支付成功与自动发卡凭证 - ${payload.orderNo}`
    : `[淘淘快递员] 订单支付成功确认通知 - ${payload.orderNo}`;

  const siteBase = resolveEmailSiteUrl(payload.siteUrl);
  const unitPrice = formatYuanCents(payload.unitPriceCents);
  const totalAmount = formatYuanCents(payload.totalAmountCents);
  const paidTime = formatDateTimeCn(payload.paidAt);
  const deliveredTime = formatDateTimeCn(payload.deliveredAt);

  // Plain text version
  const textLines: string[] = [
    isDelivered
      ? '您好，您的订单已完成支付宝付款并自动发货，以下是您的订单与卡密凭证信息：'
      : '您好，我们已收到您的支付宝付款。由于延迟支付时原库存已被释放，管理员将尽快为您补发或处理退款。',
    '',
    '========== 订单核对信息 ==========',
    `商户订单号：${payload.orderNo}`,
    `支付宝交易号：${payload.alipayTradeNo ?? '—'}`,
    `商品名称：${payload.productName}`,
    `商品规格 SKU：${payload.skuCode}`,
    `购买数量：${payload.quantity} 张`,
    `商品单价：${unitPrice}`,
    `实付金额：${totalAmount}（支付宝 Alipay）`,
    `接收与核对邮箱：${payload.contactEmail}`,
    `支付时间：${paidTime}`,
  ];

  const keyConfidentialityRemark = '请保密使用，切勿传播';

  if (isDelivered) {
    textLines.push(`发货时间：${deliveredTime}`);
    textLines.push('');
    textLines.push(`========== 已发放卡密（共 ${payload.deliveredKeys.length} 张）==========`);
    payload.deliveredKeys.forEach((k, idx) => {
      textLines.push(`${idx + 1}. ${k.keyCode}  [备注: ${keyConfidentialityRemark}]`);
    });
    textLines.push('');
    textLines.push(`卡密使用地址：${CARD_KEY_USAGE_URL}`);
    if (payload.deliveryNote) {
      textLines.push(`使用说明：${payload.deliveryNote}`);
    }
  }

  textLines.push(
    '',
    '========== 自助查单提示 ==========',
    `官网地址：${siteBase}`,
    `您可随时访问 ${siteBase} 进入「查单提取」，输入本订单号或本邮箱并配合下单设置的提取密码再次查看与导出 TXT。`,
    '安全提示：请妥善保管卡密与提取密码，勿向他人泄露。本邮件由系统自动发出，请勿直接回复。'
  );

  // Apple-HIG minimalist HTML version
  const keysHtml = isDelivered
    ? `
      <div style="margin-top:24px;">
        <div style="font-size:13px;font-weight:600;color:#1D1D1F;margin-bottom:10px;">
          已发放卡密明细（共 ${payload.deliveredKeys.length} 张）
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
        <div style="margin-top:12px;padding:10px 14px;background:#F0F7FF;border:1px solid #CFE3FA;border-radius:12px;font-size:13px;line-height:1.6;color:#1D1D1F;">
          <span style="color:#6E6E73;margin-right:6px;">卡密使用地址：</span><a href="${escapeHtml(CARD_KEY_USAGE_URL)}" target="_blank" rel="noopener noreferrer" style="color:#0071E3;font-weight:600;text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;word-break:break-all;">${escapeHtml(CARD_KEY_USAGE_URL)}</a>
        </div>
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

  return {
    orderNo: String(row.order_no),
    alipayTradeNo: row.payment_trade_no ? String(row.payment_trade_no) : null,
    contactEmail: String(row.contact_email),
    productName: String(row.product_name_snapshot),
    skuCode: String(row.sku_code_snapshot),
    deliveryNote: row.delivery_note ? String(row.delivery_note) : '',
    unitPriceCents: Number(row.unit_price_cents),
    quantity: Number(row.quantity),
    totalAmountCents: Number(row.total_amount_cents),
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    deliveredKeys,
    eventType,
    siteUrl: resolveEmailSiteUrl(),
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
