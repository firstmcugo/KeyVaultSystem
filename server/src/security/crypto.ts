import crypto from 'node:crypto';
import { env } from '../config/env.js';

const AES_KEY = Buffer.from(env.CARD_KEY_ENC_SECRET, 'hex');
const HMAC_KEY = env.HMAC_SECRET;

/**
 * Encrypt a plaintext card key with AES-256-GCM (random 12-byte IV + 16-byte AuthTag).
 * Format: v1:<iv_b64>:<tag_b64>:<ciphertext_b64>
 */
export function encryptCardKey(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted card key payload.
 */
export function decryptCardKey(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted card-key format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Deterministic keyed HMAC-SHA256 fingerprint for deduplication across Excel imports
 * without storing plaintext card keys in indexed columns.
 */
export function hashCardKey(plaintext: string): string {
  const normalized = plaintext.trim();
  return crypto.createHmac('sha256', HMAC_KEY).update(normalized, 'utf8').digest('hex');
}

/**
 * Safe masked display representation for admin tables (e.g., KV26-****-9F3A).
 */
export function maskCardKey(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 6) {
    return `${trimmed.slice(0, 1)}****${trimmed.slice(-1)}`;
  }
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}-****-${trimmed.slice(-4)}`;
}

/**
 * Sign a payment webhook payload using HMAC-SHA256.
 */
export function signWebhookPayload(orderNo: string, tradeNo: string, amountCents: number): string {
  const data = `${orderNo}|${tradeNo}|${amountCents}`;
  return crypto.createHmac('sha256', HMAC_KEY).update(data, 'utf8').digest('hex');
}

/**
 * Constant-time verification of a payment webhook HMAC-SHA256 signature.
 */
export function verifyWebhookSignature(
  orderNo: string,
  tradeNo: string,
  amountCents: number,
  signature: string
): boolean {
  const expected = signWebhookPayload(orderNo, tradeNo, amountCents);
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(signature, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Generate a readable, collision-resistant order number (e.g., KV20261230-8A3F9C21).
 */
export function generateOrderNo(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `KV${y}${m}${d}-${rand}`;
}

export function generateBatchNo(): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `IMP${stamp}-${rand}`;
}

export function generateTradeNo(): string {
  return `ALI${Date.now()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * Neutralize potential Excel/CSV formula injection when exporting user-supplied text.
 */
export function sanitizeSpreadsheetCell(value: string): string {
  if (/^[=+\-@\t\r]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

/**
 * Cryptographically secure 6-digit numeric email verification code.
 */
export function generateEmailVerificationCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Keyed HMAC-SHA256 hash binding verification code strictly to normalized email + purpose.
 * Plaintext OTP codes are never persisted to the database.
 */
export function hashEmailVerificationCode(
  email: string,
  purpose: 'register' | 'login' | 'reset_password',
  code: string
): string {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedCode = code.trim();
  return crypto
    .createHmac('sha256', HMAC_KEY)
    .update(`evc|${purpose}|${normalizedEmail}|${normalizedCode}`, 'utf8')
    .digest('hex');
}

/**
 * Constant-time verification of a 6-digit email OTP against a stored HMAC-SHA256 hex digest.
 */
export function verifyEmailVerificationCodeHash(
  email: string,
  purpose: 'register' | 'login' | 'reset_password',
  code: string,
  expectedHash: string
): boolean {
  const actualHash = hashEmailVerificationCode(email, purpose, code);
  const actualBuf = Buffer.from(actualHash, 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
