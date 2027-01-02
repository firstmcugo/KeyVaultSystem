import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve the canonical workspace root directory deterministically from this module's path,
 * never relying on accidental process.cwd().
 */
export function resolveProjectRoot(): string {
  const candidates = [
    path.resolve(__dirname, '../../..'), // dev: server/src/config -> root
    path.resolve(__dirname, '../../../../..'), // dist: server/dist/server/src/config -> root
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, 'database'))) {
      return dir;
    }
  }
  return candidates[0];
}

export const PROJECT_ROOT = resolveProjectRoot();

// Load workspace root .env cleanly in both dev (tsx src/) and compiled prod (dist/server/src/)
for (const candidate of [
  path.join(PROJECT_ROOT, '.env'),
  path.resolve(__dirname, '../../.env'),
]) {
  if (existsSync(candidate)) {
    dotenv.config({ path: candidate });
  }
}

export const CARD_KEY_USAGE_URL = 'https://www.geminipass.si';
export const DEFAULT_EMAIL_SITE_URL = 'http://taotaoky.duckdns.org';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  CLIENT_ORIGIN: z.string().default('http://localhost:5173'),

  MYSQL_HOST: z.string().default('127.0.0.1'),
  MYSQL_PORT: z.coerce.number().int().default(3306),
  MYSQL_USER: z.string().default('root'),
  MYSQL_PASSWORD: z.string().default(''),
  MYSQL_DATABASE: z.string().default('keyvault_db'),
  MYSQL_CONNECTION_LIMIT: z.coerce.number().int().min(2).max(100).default(20),

  REDIS_URL: z.string().optional().default(''),

  JWT_SECRET: z
    .string()
    .min(16)
    .default('dev-only-jwt-secret-change-me-in-production-32chars'),
  CARD_KEY_ENC_SECRET: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'CARD_KEY_ENC_SECRET must be a 64-char hex string (32 bytes)')
    .default('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
  HMAC_SECRET: z
    .string()
    .min(16)
    .default('dev-only-hmac-secret-change-me-in-production-32chars'),

  ADMIN_USERNAME: z.string().min(3).max(64).default('admin'),
  ADMIN_PASSWORD: z.string().min(8).max(128).default('Admin@KeyVault2026'),
  ADMIN_EMAIL: z.string().email().default('admin@keyvault.local'),

  ORDER_EXPIRE_MINUTES: z.coerce.number().int().min(1).max(120).default(5),
  CACHE_BASE_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
  CACHE_NULL_TTL_SECONDS: z.coerce.number().int().min(5).max(300).default(45),

  // Alipay AI 网页应用收款 runtime config
  ALIPAY_MODE: z.enum(['sandbox', 'production']).default('sandbox'),
  ALIPAY_GATEWAY: z.string().optional().default(''),
  ALIPAY_APP_ID: z.string().optional().default(''),
  ALIPAY_PRIVATE_KEY: z.string().optional().default(''),
  ALIPAY_PUBLIC_KEY: z.string().optional().default(''),
  ALIPAY_SELLER_ID: z.string().optional().default(''),
  ALIPAY_SELLER_EMAIL: z.string().optional().default(''),
  ALIPAY_RETURN_URL: z.string().optional().default(''),
  ALIPAY_NOTIFY_URL: z.string().optional().default(''),
  ALIPAY_MOBILE_WAP_ENABLED: z
    .enum(['true', 'false', ''])
    .optional()
    .default('true')
    .transform((v) => v !== 'false'),

  // SMTP Email Delivery (Order Confirmation & Card-Key Delivery)
  EMAIL_SITE_URL: z.string().trim().optional().default('http://taotaoky.duckdns.org'),
  SMTP_HOST: z.string().trim().optional().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_SECURE: z.enum(['true', 'false', '']).optional().default(''),
  SMTP_USER: z.string().trim().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  SMTP_FROM_NAME: z.string().trim().default('KEYVAULT 自动发卡中心'),
  SMTP_FROM_EMAIL: z.string().trim().optional().default(''),
});

export const env = envSchema.parse(process.env);
