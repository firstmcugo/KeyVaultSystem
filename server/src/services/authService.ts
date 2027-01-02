import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AuthUser,
  EmailVerificationPurpose,
  SendEmailCodeResponseDTO,
  UserRole,
} from '../../../shared/types.js';
import { cacheGuard } from '../cache/cacheGuard.js';
import { pool } from '../db/pool.js';
import { hashPassword, verifyPassword } from '../security/auth.js';
import {
  generateEmailVerificationCode,
  hashEmailVerificationCode,
  verifyEmailVerificationCodeHash,
} from '../security/crypto.js';
import { EmailServiceError, sendAuthVerificationEmail } from './emailService.js';

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export const EMAIL_CODE_TTL_SECONDS = 300; // 5 minutes
export const EMAIL_CODE_COOLDOWN_SECONDS = 60; // 60 seconds
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR = 5;
export const EMAIL_CODE_MAX_PER_EMAIL_PER_DAY = 10;
export const EMAIL_CODE_MAX_PER_IP_PER_HOUR = 15;

const BASIC_EMAIL_RE = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]{2,}$/;

const RESERVED_NON_ROUTABLE_SUFFIXES = [
  '.local',
  '.localhost',
  '.invalid',
  '.internal',
  '.lan',
];

/**
 * Known disposable / throwaway temp-mail domains blocked to prevent bulk spam account creation.
 */
const DISPOSABLE_EMAIL_DOMAINS = new Set<string>([
  'mailinator.com',
  'mailinator.net',
  'mailinator2.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'guerrillamail.de',
  'guerrillamailblock.com',
  'sharklasers.com',
  'grr.la',
  'pokemail.net',
  'spam4.me',
  '10minutemail.com',
  '10minutemail.net',
  '10minutemail.co.za',
  '10minmail.com',
  'tempmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'tempmail.net',
  'tempmailo.com',
  'tempail.com',
  'tmpmail.org',
  'tmpmail.net',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'cool.fr.nf',
  'jetable.fr.nf',
  'courriel.fr.nf',
  'moncourrier.fr.nf',
  'monemail.fr.nf',
  'monmail.fr.nf',
  'trashmail.com',
  'trashmail.me',
  'trashmail.net',
  'trashmail.org',
  'dispostable.com',
  'maildrop.cc',
  'getnada.com',
  'nada.email',
  'mohmal.com',
  'fakeinbox.com',
  'throwawaymail.com',
  'mailnesia.com',
  'mintemail.com',
  'spamgourmet.com',
  'emailondeck.com',
  'burnermail.io',
  'harakirimail.com',
  'inboxbear.com',
  'mailcatch.com',
  'mytemp.email',
  '1secmail.com',
  '1secmail.org',
  '1secmail.net',
  'moakt.com',
  'moakt.cc',
  'moakt.ws',
  'bccto.me',
  'chacuo.net',
  '027168.com',
  'linshi-email.com',
  'snapmail.cc',
  'mail7.io',
  'dropmail.me',
  'crazymailing.com',
  'fakemail.net',
  'getairmail.com',
  'mailtemp.info',
]);

let emailCodesTableEnsured = false;

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function normalizeEmailAddress(rawEmail: string): string {
  return rawEmail.trim().toLowerCase();
}

export function isDisposableEmailDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) return false;
  if (DISPOSABLE_EMAIL_DOMAINS.has(normalized)) return true;
  for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
    if (normalized.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates email format and rejects local non-routable and disposable temp-mail domains
 * so bulk junk account generators cannot abuse registration.
 */
export function assertAllowedVerificationEmail(rawEmail: string): string {
  const email = normalizeEmailAddress(rawEmail);
  if (!email || email.length > 160 || !BASIC_EMAIL_RE.test(email)) {
    throw new AuthError(400, 'INVALID_EMAIL', '请输入有效的邮箱地址');
  }

  const atIndex = email.lastIndexOf('@');
  const domain = atIndex >= 0 ? email.slice(atIndex + 1) : '';
  if (
    !domain ||
    domain === 'localhost' ||
    RESERVED_NON_ROUTABLE_SUFFIXES.some((suffix) => domain.endsWith(suffix))
  ) {
    throw new AuthError(400, 'INVALID_EMAIL_DOMAIN', '请输入可正常收信的真实邮箱地址');
  }

  if (isDisposableEmailDomain(domain)) {
    throw new AuthError(
      400,
      'DISPOSABLE_EMAIL_NOT_ALLOWED',
      '暂不支持临时/一次性邮箱，请使用常用真实邮箱（如 QQ、163、Gmail、Outlook 等）'
    );
  }

  return email;
}

export async function ensureEmailVerificationCodesTable(): Promise<void> {
  if (emailCodesTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_verification_codes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      email VARCHAR(160) NOT NULL,
      purpose ENUM('register', 'login', 'reset_password') NOT NULL,
      code_hash CHAR(64) NOT NULL,
      failed_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      max_attempts INT UNSIGNED NOT NULL DEFAULT 5,
      client_ip VARCHAR(64) NULL,
      expires_at DATETIME NOT NULL,
      consumed_at DATETIME NULL,
      invalidated_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_evc_email_purpose_created (email, purpose, created_at),
      KEY idx_evc_expires (expires_at),
      KEY idx_evc_ip_created (client_ip, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  const [colRows] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_TYPE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_verification_codes' AND COLUMN_NAME = 'purpose'
     LIMIT 1`
  );
  const colType = String(colRows[0]?.COLUMN_TYPE ?? '');
  if (colType && !colType.includes("'reset_password'")) {
    await pool.query(
      `ALTER TABLE email_verification_codes MODIFY COLUMN purpose ENUM('register', 'login', 'reset_password') NOT NULL`
    );
  }
  emailCodesTableEnsured = true;
}

export async function purgeExpiredEmailVerificationCodes(): Promise<number> {
  await ensureEmailVerificationCodesTable();
  const [res] = await pool.query<ResultSetHeader>(
    `DELETE FROM email_verification_codes
     WHERE expires_at < DATE_SUB(NOW(), INTERVAL 24 HOUR)
     LIMIT 500`
  );
  return Number(res.affectedRows ?? 0);
}

export async function recordAuditLog(params: {
  actorId?: number | null;
  actorUsername?: string;
  actorRole?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: Record<string, unknown>;
  ipAddress?: string;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_logs
        (actor_id, actor_username, actor_role, action, target_type, target_id, detail_json, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.actorId ?? null,
        params.actorUsername ?? 'anonymous',
        params.actorRole ?? 'guest',
        params.action,
        params.targetType ?? '',
        params.targetId ?? '',
        params.detail ? JSON.stringify(params.detail) : null,
        params.ipAddress ?? null,
      ]
    );
  } catch (err) {
    console.error('[Audit] Failed to write audit log:', err);
  }
}

/**
 * Generates and sends a 6-digit email verification OTP for buyer registration or email-code login.
 * Enforces anti-spam controls: disposable-email blocking, per-email cooldown (60s),
 * per-email hourly/daily limits, per-IP hourly limits, and per-email distributed send lock.
 */
export async function sendEmailVerificationCode(input: {
  email: string;
  purpose: EmailVerificationPurpose;
  ipAddress: string;
}): Promise<SendEmailCodeResponseDTO> {
  await ensureEmailVerificationCodesTable();

  const normalized = normalizeEmailAddress(input.email);
  if (!normalized || normalized.length > 160 || !BASIC_EMAIL_RE.test(normalized)) {
    throw new AuthError(400, 'INVALID_EMAIL', '请输入有效的邮箱地址');
  }

  let actorId: number | null = null;
  let actorUsername = 'anonymous';
  let actorRole = 'guest';

  if (input.purpose === 'login' || input.purpose === 'reset_password') {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, username, email, role, status, locked_until
       FROM users
       WHERE email = ?
       LIMIT 1`,
      [normalized]
    );
    const userRow = rows[0];
    if (!userRow) {
      throw new AuthError(
        404,
        'ACCOUNT_NOT_FOUND',
        input.purpose === 'reset_password'
          ? '未找到绑定该邮箱的账号，请核对邮箱地址'
          : '该邮箱尚未注册，请先切换至「立即注册」完成邮箱验证注册'
      );
    }
    if (userRow.role === 'admin') {
      throw new AuthError(
        403,
        'ADMIN_PASSWORD_LOGIN_ONLY',
        input.purpose === 'reset_password'
          ? '管理员账号不支持前台邮箱重置密码，请在后台或运维端修改'
          : '管理员账号请使用「密码登录」方式验证身份'
      );
    }
    if (userRow.status !== 'active') {
      throw new AuthError(403, 'ACCOUNT_DISABLED', '该账号已被停用');
    }
    if (
      input.purpose === 'login' &&
      userRow.locked_until &&
      new Date(userRow.locked_until).getTime() > Date.now()
    ) {
      const remainMin = Math.ceil((new Date(userRow.locked_until).getTime() - Date.now()) / 60000);
      throw new AuthError(
        423,
        'ACCOUNT_LOCKED',
        `账号已暂时锁定，请在 ${remainMin} 分钟后重试`
      );
    }

    assertAllowedVerificationEmail(normalized);
    actorId = Number(userRow.id);
    actorUsername = String(userRow.username);
    actorRole = String(userRow.role);
  } else {
    assertAllowedVerificationEmail(normalized);
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM users WHERE email = ? LIMIT 1',
      [normalized]
    );
    if (existing.length > 0) {
      throw new AuthError(409, 'EMAIL_TAKEN', '该邮箱已被注册，请直接登录');
    }
  }

  const lockKey = `evc:send:${input.purpose}:${normalized}`;
  const provider = cacheGuard.getProvider();
  const lockToken = await provider.acquireLock(lockKey, 15_000);
  if (!lockToken) {
    throw new AuthError(429, 'EMAIL_CODE_BUSY', '验证码正在发送中，请稍候片刻再试');
  }

  try {
    // 1. Per-(email, purpose) 60s cooldown check
    const [recentRows] = await pool.query<RowDataPacket[]>(
      `SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS elapsed_sec
       FROM email_verification_codes
       WHERE email = ? AND purpose = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
       ORDER BY id DESC
       LIMIT 1`,
      [normalized, input.purpose, EMAIL_CODE_COOLDOWN_SECONDS]
    );
    if (recentRows.length > 0) {
      const elapsed = Math.max(0, Number(recentRows[0].elapsed_sec ?? 0));
      if (elapsed < EMAIL_CODE_COOLDOWN_SECONDS) {
        const retryAfterSeconds = Math.max(1, EMAIL_CODE_COOLDOWN_SECONDS - elapsed);
        throw new AuthError(
          429,
          'EMAIL_CODE_COOLDOWN',
          `验证码发送过于频繁，请在 ${retryAfterSeconds} 秒后重试`,
          { retryAfterSeconds }
        );
      }
    }

    // 2. Per-email hourly and daily caps (anti-email-bombing)
    const [emailQuotaRows] = await pool.query<RowDataPacket[]>(
      `SELECT
         SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR) THEN 1 ELSE 0 END) AS hour_cnt,
         COUNT(*) AS day_cnt
       FROM email_verification_codes
       WHERE email = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
      [normalized]
    );
    const emailHourCnt = Number(emailQuotaRows[0]?.hour_cnt ?? 0);
    const emailDayCnt = Number(emailQuotaRows[0]?.day_cnt ?? 0);
    if (emailHourCnt >= EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR) {
      throw new AuthError(
        429,
        'EMAIL_CODE_LIMIT_REACHED',
        '该邮箱 1 小时内获取验证码次数已达上限，请稍后再试'
      );
    }
    if (emailDayCnt >= EMAIL_CODE_MAX_PER_EMAIL_PER_DAY) {
      throw new AuthError(
        429,
        'EMAIL_CODE_LIMIT_REACHED',
        '该邮箱今日获取验证码次数已达上限，请明日再试'
      );
    }

    // 3. Per-IP hourly cap (prevents one bot IP from spraying codes across arbitrary emails)
    if (input.ipAddress && input.ipAddress !== 'unknown') {
      const [ipQuotaRows] = await pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS ip_hour_cnt
         FROM email_verification_codes
         WHERE client_ip = ?
           AND created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
        [input.ipAddress]
      );
      if (Number(ipQuotaRows[0]?.ip_hour_cnt ?? 0) >= EMAIL_CODE_MAX_PER_IP_PER_HOUR) {
        throw new AuthError(
          429,
          'EMAIL_CODE_IP_LIMIT_REACHED',
          '当前网络获取验证码过于频繁，请 1 小时后再试'
        );
      }
    }

    const code = generateEmailVerificationCode();
    const codeHash = hashEmailVerificationCode(normalized, input.purpose, code);
    const safeIp = input.ipAddress ? input.ipAddress.slice(0, 64) : null;

    // Insert hashed OTP before SMTP delivery so the code is immediately verifiable upon arrival
    const [insertRes] = await pool.query<ResultSetHeader>(
      `INSERT INTO email_verification_codes
        (email, purpose, code_hash, failed_attempts, max_attempts, client_ip, expires_at)
       VALUES (?, ?, ?, 0, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))`,
      [
        normalized,
        input.purpose,
        codeHash,
        EMAIL_CODE_MAX_ATTEMPTS,
        safeIp,
        EMAIL_CODE_TTL_SECONDS,
      ]
    );
    const insertedId = insertRes.insertId;

    try {
      const sent = await sendAuthVerificationEmail({
        email: normalized,
        code,
        purpose: input.purpose,
        expiresInMinutes: Math.round(EMAIL_CODE_TTL_SECONDS / 60),
        requestedAt: new Date().toISOString(),
        clientIp: input.ipAddress,
      });

      // Invalidate any older active codes for the same (email, purpose) once delivery succeeds
      await pool.query(
        `UPDATE email_verification_codes
         SET invalidated_at = NOW()
         WHERE email = ? AND purpose = ?
           AND id < ?
           AND consumed_at IS NULL
           AND invalidated_at IS NULL`,
        [normalized, input.purpose, insertedId]
      );

      await recordAuditLog({
        actorId,
        actorUsername,
        actorRole,
        action: 'EMAIL_CODE_SENT',
        targetType: 'auth',
        targetId: normalized,
        detail: {
          purpose: input.purpose,
          messageId: sent.messageId,
        },
        ipAddress: input.ipAddress,
      });

      return {
        ok: true,
        email: normalized,
        purpose: input.purpose,
        expiresInSeconds: EMAIL_CODE_TTL_SECONDS,
        cooldownSeconds: EMAIL_CODE_COOLDOWN_SECONDS,
        message: `验证码已发送至 ${normalized}，${Math.round(EMAIL_CODE_TTL_SECONDS / 60)} 分钟内有效`,
      };
    } catch (err) {
      // Remove unsent OTP row so transient SMTP failures do not burn the user's cooldown or old code
      await pool
        .query('DELETE FROM email_verification_codes WHERE id = ?', [insertedId])
        .catch(() => {});

      const errMsg = err instanceof Error ? err.message : '验证码邮件发送失败';
      await recordAuditLog({
        actorId,
        actorUsername,
        actorRole,
        action: 'EMAIL_CODE_SEND_FAILED',
        targetType: 'auth',
        targetId: normalized,
        detail: { purpose: input.purpose, error: errMsg },
        ipAddress: input.ipAddress,
      });

      if (err instanceof EmailServiceError) {
        throw new AuthError(err.statusCode, err.code, err.message);
      }
      throw new AuthError(502, 'EMAIL_SEND_FAILED', errMsg);
    }
  } finally {
    await provider.releaseLock(lockKey, lockToken).catch(() => {});
  }
}

/**
 * Atomically verifies and consumes the latest active OTP inside an open MySQL transaction.
 * Important: on wrong/expired OTP, this helper commits the failure counter / invalidation update
 * so brute-force attempts are persisted, and signals `committedFailure = true` before throwing.
 */
async function verifyAndConsumeEmailCodeInTx(
  conn: PoolConnection,
  params: {
    email: string;
    purpose: EmailVerificationPurpose;
    code: string;
    ipAddress: string;
    actorId?: number | null;
    actorUsername?: string;
    actorRole?: string;
  }
): Promise<{ codeId: number }> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, code_hash, failed_attempts, max_attempts, (expires_at <= NOW()) AS is_expired
     FROM email_verification_codes
     WHERE email = ? AND purpose = ?
       AND consumed_at IS NULL
       AND invalidated_at IS NULL
     ORDER BY id DESC
     LIMIT 1
     FOR UPDATE`,
    [params.email, params.purpose]
  );

  const row = rows[0];
  if (!row) {
    await conn.rollback();
    throw new AuthError(400, 'EMAIL_CODE_NOT_FOUND', '请先获取邮箱验证码或验证码已失效');
  }

  const codeId = Number(row.id);
  const isExpired = Number(row.is_expired) === 1;
  if (isExpired) {
    await conn.query('UPDATE email_verification_codes SET invalidated_at = NOW() WHERE id = ?', [
      codeId,
    ]);
    await conn.commit();
    throw new AuthError(400, 'EMAIL_CODE_EXPIRED', '邮箱验证码已过期，请重新获取');
  }

  const valid = verifyEmailVerificationCodeHash(
    params.email,
    params.purpose,
    params.code,
    String(row.code_hash)
  );
  if (!valid) {
    const nextFailed = Number(row.failed_attempts ?? 0) + 1;
    const maxAttempts = Number(row.max_attempts ?? EMAIL_CODE_MAX_ATTEMPTS);
    const shouldInvalidate = nextFailed >= maxAttempts;

    await conn.query(
      `UPDATE email_verification_codes
       SET failed_attempts = ?,
           invalidated_at = ${shouldInvalidate ? 'NOW()' : 'NULL'}
       WHERE id = ?`,
      [nextFailed, codeId]
    );
    await conn.commit();

    await recordAuditLog({
      actorId: params.actorId ?? null,
      actorUsername: params.actorUsername ?? 'anonymous',
      actorRole: params.actorRole ?? 'guest',
      action: 'EMAIL_CODE_VERIFY_FAILED',
      targetType: 'auth',
      targetId: params.email,
      detail: {
        purpose: params.purpose,
        failedAttempts: nextFailed,
        invalidated: shouldInvalidate,
      },
      ipAddress: params.ipAddress,
    });

    if (shouldInvalidate) {
      throw new AuthError(
        400,
        'EMAIL_CODE_INVALIDATED',
        `邮箱验证码连续 ${maxAttempts} 次错误已失效，请重新获取`
      );
    }
    throw new AuthError(
      400,
      'EMAIL_CODE_INVALID',
      `邮箱验证码错误（剩余 ${maxAttempts - nextFailed} 次尝试机会）`
    );
  }

  const [consumeRes] = await conn.query<ResultSetHeader>(
    `UPDATE email_verification_codes
     SET consumed_at = NOW()
     WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [codeId]
  );
  if (consumeRes.affectedRows !== 1) {
    await conn.rollback();
    throw new AuthError(400, 'EMAIL_CODE_USED', '邮箱验证码已使用，请重新获取');
  }

  return { codeId };
}

export async function registerBuyer(input: {
  username: string;
  email: string;
  emailCode: string;
  password: string;
  ipAddress: string;
}): Promise<AuthUser> {
  await ensureEmailVerificationCodesTable();

  const username = input.username.trim();
  const email = assertAllowedVerificationEmail(input.email);
  const emailCode = input.emailCode.trim();

  // Pre-check uniqueness before consuming OTP so a taken username does not waste a valid code
  const [existing] = await pool.query<RowDataPacket[]>(
    'SELECT id, username, email FROM users WHERE username = ? OR email = ? LIMIT 1',
    [username, email]
  );
  if (existing.length > 0) {
    const dup = existing[0];
    if (String(dup.username).toLowerCase() === username.toLowerCase()) {
      throw new AuthError(409, 'USERNAME_TAKEN', '该用户名已被注册');
    }
    throw new AuthError(409, 'EMAIL_TAKEN', '该邮箱已被注册');
  }

  // Hash password outside the DB transaction to avoid holding row locks during bcrypt work
  const passwordHash = await hashPassword(input.password);

  const conn = await pool.getConnection();
  let txOpen = false;
  try {
    await conn.beginTransaction();
    txOpen = true;

    try {
      await verifyAndConsumeEmailCodeInTx(conn, {
        email,
        purpose: 'register',
        code: emailCode,
        ipAddress: input.ipAddress,
        actorUsername: username,
      });
    } catch (err) {
      // verifyAndConsumeEmailCodeInTx already finalized (committed or rolled back) the transaction
      txOpen = false;
      throw err;
    }

    let insertId: number;
    try {
      const [res] = await conn.query<ResultSetHeader>(
        'INSERT INTO users (username, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)',
        [username, email, passwordHash, 'user', 'active']
      );
      insertId = res.insertId;
    } catch (err: unknown) {
      await conn.rollback();
      txOpen = false;
      const mysqlErr = err as { code?: string; message?: string };
      if (mysqlErr?.code === 'ER_DUP_ENTRY') {
        if (mysqlErr.message?.includes('uk_users_username')) {
          throw new AuthError(409, 'USERNAME_TAKEN', '该用户名已被注册');
        }
        throw new AuthError(409, 'EMAIL_TAKEN', '该邮箱已被注册');
      }
      throw err;
    }

    await conn.commit();
    txOpen = false;

    const user: AuthUser = {
      id: insertId,
      username,
      email,
      role: 'user',
    };

    await recordAuditLog({
      actorId: user.id,
      actorUsername: user.username,
      actorRole: 'user',
      action: 'USER_REGISTER',
      targetType: 'user',
      targetId: String(user.id),
      detail: { email, emailVerified: true },
      ipAddress: input.ipAddress,
    });

    return user;
  } catch (err) {
    if (txOpen) {
      await conn.rollback().catch(() => {});
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function loginWithEmailCode(input: {
  email: string;
  emailCode: string;
  ipAddress: string;
}): Promise<AuthUser> {
  await ensureEmailVerificationCodesTable();

  const email = normalizeEmailAddress(input.email);
  const emailCode = input.emailCode.trim();

  if (!email || !BASIC_EMAIL_RE.test(email)) {
    throw new AuthError(400, 'INVALID_EMAIL', '请输入有效的邮箱地址');
  }

  const conn = await pool.getConnection();
  let txOpen = false;
  try {
    await conn.beginTransaction();
    txOpen = true;

    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT id, username, email, role, status, locked_until
       FROM users
       WHERE email = ?
       LIMIT 1
       FOR UPDATE`,
      [email]
    );

    const userRow = rows[0];
    if (!userRow) {
      await conn.rollback();
      txOpen = false;
      throw new AuthError(404, 'ACCOUNT_NOT_FOUND', '该邮箱尚未注册，请先注册买家账号');
    }

    if (userRow.role === 'admin') {
      await conn.rollback();
      txOpen = false;
      await recordAuditLog({
        actorId: Number(userRow.id),
        actorUsername: String(userRow.username),
        actorRole: 'admin',
        action: 'ADMIN_EMAIL_CODE_LOGIN_DENIED',
        targetType: 'auth',
        targetId: String(userRow.id),
        ipAddress: input.ipAddress,
      });
      throw new AuthError(
        403,
        'ADMIN_PASSWORD_LOGIN_ONLY',
        '管理员账号请使用「密码登录」方式验证身份'
      );
    }

    if (userRow.status !== 'active') {
      await conn.rollback();
      txOpen = false;
      throw new AuthError(403, 'ACCOUNT_DISABLED', '该账号已被停用');
    }

    if (userRow.locked_until && new Date(userRow.locked_until).getTime() > Date.now()) {
      const remainMin = Math.ceil((new Date(userRow.locked_until).getTime() - Date.now()) / 60000);
      await conn.rollback();
      txOpen = false;
      throw new AuthError(
        423,
        'ACCOUNT_LOCKED',
        `账号已暂时锁定，请在 ${remainMin} 分钟后重试`
      );
    }

    try {
      await verifyAndConsumeEmailCodeInTx(conn, {
        email,
        purpose: 'login',
        code: emailCode,
        ipAddress: input.ipAddress,
        actorId: Number(userRow.id),
        actorUsername: String(userRow.username),
        actorRole: String(userRow.role),
      });
    } catch (err) {
      txOpen = false;
      throw err;
    }

    await conn.query(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ?',
      [userRow.id]
    );

    await conn.commit();
    txOpen = false;

    const authUser: AuthUser = {
      id: Number(userRow.id),
      username: String(userRow.username),
      email: userRow.email ? String(userRow.email) : null,
      role: 'user',
    };

    await recordAuditLog({
      actorId: authUser.id,
      actorUsername: authUser.username,
      actorRole: authUser.role,
      action: 'USER_EMAIL_CODE_LOGIN_SUCCESS',
      targetType: 'auth',
      targetId: String(authUser.id),
      detail: { email },
      ipAddress: input.ipAddress,
    });

    return authUser;
  } catch (err) {
    if (txOpen) {
      await conn.rollback().catch(() => {});
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function authenticateAccount(input: {
  username: string;
  password: string;
  expectedRole?: UserRole;
  ipAddress: string;
}): Promise<AuthUser> {
  const loginKey = input.username.trim();

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, username, email, password_hash, role, status, failed_login_attempts, locked_until
     FROM users
     WHERE username = ? OR email = ?
     LIMIT 1`,
    [loginKey, loginKey.toLowerCase()]
  );

  const userRow = rows[0];
  if (!userRow) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', '账号或密码错误');
  }

  if (userRow.status !== 'active') {
    throw new AuthError(403, 'ACCOUNT_DISABLED', '该账号已被停用');
  }

  if (input.expectedRole && userRow.role !== input.expectedRole) {
    await recordAuditLog({
      actorId: Number(userRow.id),
      actorUsername: String(userRow.username),
      actorRole: String(userRow.role),
      action: 'LOGIN_ROLE_DENIED',
      targetType: 'auth',
      targetId: input.expectedRole,
      ipAddress: input.ipAddress,
    });
    throw new AuthError(403, 'ADMIN_ROLE_REQUIRED', '该账号不是管理员账号，无法进入管理后台');
  }

  if (userRow.locked_until && new Date(userRow.locked_until).getTime() > Date.now()) {
    const remainMin = Math.ceil((new Date(userRow.locked_until).getTime() - Date.now()) / 60000);
    throw new AuthError(
      423,
      'ACCOUNT_LOCKED',
      `密码连续错误次数过多，账号已暂时锁定，请在 ${remainMin} 分钟后重试`
    );
  }

  const valid = await verifyPassword(input.password, String(userRow.password_hash));
  if (!valid) {
    const nextFails = Number(userRow.failed_login_attempts ?? 0) + 1;
    const shouldLock = nextFails >= MAX_FAILED_ATTEMPTS;

    await pool.query(
      `UPDATE users
       SET failed_login_attempts = ?,
           locked_until = ${shouldLock ? `DATE_ADD(NOW(), INTERVAL ${LOCK_MINUTES} MINUTE)` : 'NULL'}
       WHERE id = ?`,
      [nextFails, userRow.id]
    );

    await recordAuditLog({
      actorId: Number(userRow.id),
      actorUsername: String(userRow.username),
      actorRole: String(userRow.role),
      action: shouldLock ? 'LOGIN_LOCKED' : 'LOGIN_FAILED',
      targetType: 'auth',
      targetId: String(userRow.id),
      detail: { failedAttempts: nextFails },
      ipAddress: input.ipAddress,
    });

    if (shouldLock) {
      throw new AuthError(
        423,
        'ACCOUNT_LOCKED',
        `连续 ${MAX_FAILED_ATTEMPTS} 次密码错误，账号已锁定 ${LOCK_MINUTES} 分钟`
      );
    }
    throw new AuthError(
      401,
      'INVALID_CREDENTIALS',
      `账号或密码错误（剩余 ${MAX_FAILED_ATTEMPTS - nextFails} 次尝试机会）`
    );
  }

  await pool.query(
    'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ?',
    [userRow.id]
  );

  const authUser: AuthUser = {
    id: Number(userRow.id),
    username: String(userRow.username),
    email: userRow.email ? String(userRow.email) : null,
    role: userRow.role === 'admin' ? 'admin' : 'user',
  };

  await recordAuditLog({
    actorId: authUser.id,
    actorUsername: authUser.username,
    actorRole: authUser.role,
    action: authUser.role === 'admin' ? 'ADMIN_LOGIN_SUCCESS' : 'USER_LOGIN_SUCCESS',
    targetType: 'auth',
    targetId: String(authUser.id),
    ipAddress: input.ipAddress,
  });

  return authUser;
}

export async function resetPasswordWithEmailCode(input: {
  email: string;
  emailCode: string;
  newPassword: string;
  ipAddress: string;
}): Promise<AuthUser> {
  await ensureEmailVerificationCodesTable();
  const email = normalizeEmailAddress(input.email);
  const emailCode = input.emailCode.trim();
  if (!email || !BASIC_EMAIL_RE.test(email)) {
    throw new AuthError(400, 'INVALID_EMAIL', '请输入有效的邮箱地址');
  }

  const newHash = await hashPassword(input.newPassword);
  const conn = await pool.getConnection();
  let txOpen = false;

  try {
    await conn.beginTransaction();
    txOpen = true;

    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT id, username, email, role, status
       FROM users
       WHERE email = ?
       LIMIT 1
       FOR UPDATE`,
      [email]
    );
    const userRow = rows[0];
    if (!userRow) {
      await conn.rollback();
      txOpen = false;
      throw new AuthError(404, 'ACCOUNT_NOT_FOUND', '未找到绑定该邮箱的账号');
    }
    if (userRow.role === 'admin') {
      await conn.rollback();
      txOpen = false;
      throw new AuthError(
        403,
        'ADMIN_PASSWORD_LOGIN_ONLY',
        '管理员账号不支持前台邮箱重置密码'
      );
    }
    if (userRow.status !== 'active') {
      await conn.rollback();
      txOpen = false;
      throw new AuthError(403, 'ACCOUNT_DISABLED', '该账号已被停用');
    }

    try {
      await verifyAndConsumeEmailCodeInTx(conn, {
        email,
        purpose: 'reset_password',
        code: emailCode,
        ipAddress: input.ipAddress,
        actorId: Number(userRow.id),
        actorUsername: String(userRow.username),
        actorRole: String(userRow.role),
      });
    } catch (err) {
      txOpen = false;
      throw err;
    }

    await conn.query(
      `UPDATE users
       SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW()
       WHERE id = ?`,
      [newHash, userRow.id]
    );

    await conn.commit();
    txOpen = false;

    const authUser: AuthUser = {
      id: Number(userRow.id),
      username: String(userRow.username),
      email: userRow.email ? String(userRow.email) : null,
      role: 'user',
    };

    await recordAuditLog({
      actorId: authUser.id,
      actorUsername: authUser.username,
      actorRole: authUser.role,
      action: 'USER_PASSWORD_RESET',
      targetType: 'auth',
      targetId: String(authUser.id),
      detail: { email },
      ipAddress: input.ipAddress,
    });

    return authUser;
  } catch (err) {
    if (txOpen) {
      await conn.rollback().catch(() => {});
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function changeUserPassword(input: {
  user: AuthUser;
  currentPassword: string;
  newPassword: string;
  ipAddress: string;
}): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, password_hash, status FROM users WHERE id = ? LIMIT 1',
    [input.user.id]
  );
  const row = rows[0];
  if (!row || row.status !== 'active') {
    throw new AuthError(404, 'ACCOUNT_NOT_FOUND', '当前账号状态异常，无法修改密码');
  }

  const valid = await verifyPassword(input.currentPassword, String(row.password_hash));
  if (!valid) {
    throw new AuthError(401, 'INVALID_CURRENT_PASSWORD', '当前密码输入错误');
  }

  if (input.currentPassword === input.newPassword) {
    throw new AuthError(400, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同');
  }

  const newHash = await hashPassword(input.newPassword);
  await pool.query(
    'UPDATE users SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL WHERE id = ?',
    [newHash, input.user.id]
  );

  await recordAuditLog({
    actorId: input.user.id,
    actorUsername: input.user.username,
    actorRole: input.user.role,
    action: 'USER_PASSWORD_CHANGED',
    targetType: 'auth',
    targetId: String(input.user.id),
    ipAddress: input.ipAddress,
  });
}
