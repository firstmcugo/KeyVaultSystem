import type { RowDataPacket } from 'mysql2/promise';
import type { AuthUser, SiteConfigDTO } from '../../../shared/types.js';
import { CARD_KEY_USAGE_URL } from '../config/env.js';
import { pool } from '../db/pool.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { recordAuditLog } from './authService.js';

export const SITE_CONFIG_SETTING_KEY = 'site_public_config_v1';
const CACHE_KEY_SITE_CONFIG = 'site:config:v1';

export const DEFAULT_SITE_CONFIG: SiteConfigDTO = {
  siteNoticeEnabled: true,
  siteNoticeTitle: '购前须知与售后说明',
  siteNoticeItems: [
    '本站售卖卡密或成品号，一旦售出概不退款，卡密认证失败可重复使用。',
    '购买成功后订单显示卡密和认证网址，进入认证网址查看认证步骤。',
    '有售后需求点击主页售后按钮。',
  ],
  supportLabel: 'Telegram 客服群组',
  supportUrl: 'https://t.me/+nY9yTVnUnt03NDZl',
  cardKeyUsageUrl: CARD_KEY_USAGE_URL,
  sheerIdVideoUrl: '/videos/student-sheerid-guide.mp4',
  allowGuestCheckout: true,
  maxPendingOrdersPerUser: 2,
  maxPendingOrdersPerIp: 3,
  updatedBy: null,
  updatedAt: null,
};

let siteSettingsTableEnsured = false;

export class SiteConfigError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export async function ensureSiteSettingsTable(): Promise<void> {
  if (siteSettingsTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key VARCHAR(64) NOT NULL,
      setting_value TEXT NOT NULL,
      updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (setting_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);

  // Widen legacy VARCHAR(500) column cleanly to TEXT so full JSON site config never truncates
  const [cols] = await pool.query<RowDataPacket[]>(
    `SELECT DATA_TYPE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'system_settings' AND COLUMN_NAME = 'setting_value'
     LIMIT 1`
  );
  const dataType = String(cols[0]?.DATA_TYPE ?? '').toLowerCase();
  if (dataType && dataType !== 'text' && dataType !== 'mediumtext' && dataType !== 'longtext') {
    await pool.query(`ALTER TABLE system_settings MODIFY COLUMN setting_value TEXT NOT NULL`);
  }
  siteSettingsTableEnsured = true;
}

export function isSafeHttpOrRelativeUrl(url: string, allowRelative: boolean): boolean {
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500) return false;
  if (allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !/[\r\n\s"'<>]/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function normalizeSiteConfigInput(
  raw: Partial<SiteConfigDTO>,
  fallback: SiteConfigDTO = DEFAULT_SITE_CONFIG
): SiteConfigDTO {
  const siteNoticeEnabled =
    typeof raw.siteNoticeEnabled === 'boolean' ? raw.siteNoticeEnabled : fallback.siteNoticeEnabled;

  const siteNoticeTitle =
    typeof raw.siteNoticeTitle === 'string' && raw.siteNoticeTitle.trim().length > 0
      ? raw.siteNoticeTitle.trim().slice(0, 60)
      : fallback.siteNoticeTitle;

  let siteNoticeItems = fallback.siteNoticeItems;
  if (Array.isArray(raw.siteNoticeItems)) {
    const cleaned = raw.siteNoticeItems
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0)
      .slice(0, 8)
      .map((item) => item.slice(0, 240));
    if (cleaned.length > 0) {
      siteNoticeItems = cleaned;
    }
  }

  const supportLabel =
    typeof raw.supportLabel === 'string' && raw.supportLabel.trim().length > 0
      ? raw.supportLabel.trim().slice(0, 60)
      : fallback.supportLabel;

  const supportUrl =
    typeof raw.supportUrl === 'string' && raw.supportUrl.trim().length > 0
      ? raw.supportUrl.trim()
      : fallback.supportUrl;
  if (!isSafeHttpOrRelativeUrl(supportUrl, false)) {
    throw new SiteConfigError(400, 'INVALID_SUPPORT_URL', '售后群组/客服链接必须为合法的 HTTP/HTTPS 地址');
  }

  const cardKeyUsageUrl =
    typeof raw.cardKeyUsageUrl === 'string' && raw.cardKeyUsageUrl.trim().length > 0
      ? raw.cardKeyUsageUrl.trim()
      : fallback.cardKeyUsageUrl;
  if (!isSafeHttpOrRelativeUrl(cardKeyUsageUrl, false)) {
    throw new SiteConfigError(400, 'INVALID_USAGE_URL', '卡密认证网址必须为合法的 HTTP/HTTPS 地址');
  }

  const sheerIdVideoUrl =
    typeof raw.sheerIdVideoUrl === 'string' && raw.sheerIdVideoUrl.trim().length > 0
      ? raw.sheerIdVideoUrl.trim()
      : fallback.sheerIdVideoUrl;
  if (!isSafeHttpOrRelativeUrl(sheerIdVideoUrl, true)) {
    throw new SiteConfigError(
      400,
      'INVALID_VIDEO_URL',
      '教程视频地址必须为站内相对路径（如 /videos/...）或合法的 HTTP/HTTPS 地址'
    );
  }

  const allowGuestCheckout =
    typeof raw.allowGuestCheckout === 'boolean'
      ? raw.allowGuestCheckout
      : fallback.allowGuestCheckout;

  const maxPendingOrdersPerUser =
    raw.maxPendingOrdersPerUser !== undefined
      ? Math.max(1, Math.min(10, Math.floor(Number(raw.maxPendingOrdersPerUser))))
      : fallback.maxPendingOrdersPerUser;
  if (!Number.isFinite(maxPendingOrdersPerUser)) {
    throw new SiteConfigError(400, 'INVALID_PENDING_LIMIT', '单账号并发待支付上限须为 1~10 的整数');
  }

  const maxPendingOrdersPerIp =
    raw.maxPendingOrdersPerIp !== undefined
      ? Math.max(1, Math.min(20, Math.floor(Number(raw.maxPendingOrdersPerIp))))
      : fallback.maxPendingOrdersPerIp;
  if (!Number.isFinite(maxPendingOrdersPerIp)) {
    throw new SiteConfigError(400, 'INVALID_PENDING_LIMIT', '单 IP 并发待支付上限须为 1~20 的整数');
  }

  return {
    siteNoticeEnabled,
    siteNoticeTitle,
    siteNoticeItems,
    supportLabel,
    supportUrl,
    cardKeyUsageUrl,
    sheerIdVideoUrl,
    allowGuestCheckout,
    maxPendingOrdersPerUser,
    maxPendingOrdersPerIp,
    updatedBy: fallback.updatedBy,
    updatedAt: fallback.updatedAt,
  };
}

export async function getSiteConfig(): Promise<SiteConfigDTO> {
  return cacheGuard.getWithLogicalExpire<SiteConfigDTO>({
    cacheKey: CACHE_KEY_SITE_CONFIG,
    logicalTtlSeconds: 30,
    physicalTtlSeconds: 300,
    loader: async () => {
      try {
        await ensureSiteSettingsTable();
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT setting_value, updated_by, updated_at
           FROM system_settings
           WHERE setting_key = ?
           LIMIT 1`,
          [SITE_CONFIG_SETTING_KEY]
        );
        const row = rows[0];
        if (!row || !row.setting_value) {
          return { ...DEFAULT_SITE_CONFIG };
        }
        const parsed = JSON.parse(String(row.setting_value)) as Partial<SiteConfigDTO>;
        const normalized = normalizeSiteConfigInput(parsed, DEFAULT_SITE_CONFIG);
        return {
          ...normalized,
          updatedBy: row.updated_by ? String(row.updated_by) : null,
          updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        };
      } catch {
        return { ...DEFAULT_SITE_CONFIG };
      }
    },
  });
}

export async function updateSiteConfig(
  patch: Partial<SiteConfigDTO>,
  admin: AuthUser,
  ipAddress: string
): Promise<SiteConfigDTO> {
  await ensureSiteSettingsTable();
  const current = await getSiteConfig();
  const next = normalizeSiteConfigInput(patch, current);

  const storedPayload = {
    siteNoticeEnabled: next.siteNoticeEnabled,
    siteNoticeTitle: next.siteNoticeTitle,
    siteNoticeItems: next.siteNoticeItems,
    supportLabel: next.supportLabel,
    supportUrl: next.supportUrl,
    cardKeyUsageUrl: next.cardKeyUsageUrl,
    sheerIdVideoUrl: next.sheerIdVideoUrl,
    allowGuestCheckout: next.allowGuestCheckout,
    maxPendingOrdersPerUser: next.maxPendingOrdersPerUser,
    maxPendingOrdersPerIp: next.maxPendingOrdersPerIp,
  };

  await pool.query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE
       setting_value = VALUES(setting_value),
       updated_by = VALUES(updated_by)`,
    [SITE_CONFIG_SETTING_KEY, JSON.stringify(storedPayload), admin.username]
  );

  await cacheGuard.invalidate(CACHE_KEY_SITE_CONFIG);

  const saved: SiteConfigDTO = {
    ...storedPayload,
    updatedBy: admin.username,
    updatedAt: new Date().toISOString(),
  };

  await recordAuditLog({
    actorId: admin.id,
    actorUsername: admin.username,
    actorRole: admin.role,
    action: 'SITE_CONFIG_UPDATED',
    targetType: 'system_setting',
    targetId: SITE_CONFIG_SETTING_KEY,
    detail: storedPayload,
    ipAddress,
  });

  return saved;
}
