import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { AuthUser, UserRole } from '../../../shared/types.js';
import { pool } from '../db/pool.js';
import { hashPassword, verifyPassword } from '../security/auth.js';

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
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

export async function registerBuyer(input: {
  username: string;
  email: string;
  password: string;
  ipAddress: string;
}): Promise<AuthUser> {
  const username = input.username.trim();
  const email = input.email.trim().toLowerCase();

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

  const passwordHash = await hashPassword(input.password);
  const [res] = await pool.query<ResultSetHeader>(
    'INSERT INTO users (username, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)',
    [username, email, passwordHash, 'user', 'active']
  );

  const user: AuthUser = {
    id: res.insertId,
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
    ipAddress: input.ipAddress,
  });

  return user;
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
