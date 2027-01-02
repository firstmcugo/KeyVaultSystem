import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AlipaySdk } from 'alipay-sdk';
import { env, PROJECT_ROOT } from '../config/env.js';
import type { AlipayRuntimeStatusDTO } from '../../../shared/types.js';

export const ALIPAY_SANDBOX_GATEWAY = 'https://openapi-sandbox.dl.alipaydev.com/gateway.do';
export const ALIPAY_PRODUCTION_GATEWAY = 'https://openapi.alipay.com/gateway.do';

export interface AlipayRuntimeConfig {
  mode: 'sandbox' | 'production';
  source: 'sandbox_json' | 'env';
  appId: string;
  /** Raw base64 private key string without PEM headers (Node.js SDK requirement) */
  privateKey: string;
  keyType: 'PKCS1' | 'PKCS8';
  alipayPublicKey: string;
  gateway: string;
  sellerId?: string;
  sellerEmail?: string;
  returnUrl: string;
  notifyUrl?: string;
}

export class AlipayConfigError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

interface SandboxJsonPayload {
  appIds?: Array<{
    appId?: string;
    appPrivateKey?: string;
    appPrivatePkcsKey?: string;
    appPublicKey?: string;
    alipayPublicKey?: string;
  }>;
  sandboxAccounts?: {
    partner?: {
      userId?: string;
      email?: string;
    };
    user?: {
      userId?: string;
      email?: string;
      logonPassword?: string;
      payPassword?: string;
    };
  };
}

function getDefaultReturnUrl(): string {
  const custom = env.ALIPAY_RETURN_URL.trim();
  if (custom.length > 0) return custom;
  return `${env.CLIENT_ORIGIN.replace(/\/+$/, '')}/payment/alipay/return`;
}

function getValidatedNotifyUrl(): string | undefined {
  const raw = env.ALIPAY_NOTIFY_URL.trim();
  if (!raw) return undefined;
  if (!/^https?:\/\/[^\s]+$/i.test(raw)) {
    throw new AlipayConfigError(
      'ALIPAY_INVALID_NOTIFY_URL',
      'ALIPAY_NOTIFY_URL 必须为合法的公网 HTTP/HTTPS 地址，本地未部署时请留空'
    );
  }
  return raw;
}

function nonEmpty(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function rejectPlaceholder(val: string, fieldName: string): string {
  if (
    !val ||
    /placeholder|your[-_]?|example|change[-_]?me|<--/i.test(val)
  ) {
    throw new AlipayConfigError(
      'ALIPAY_CONFIG_INVALID',
      `支付宝配置字段 ${fieldName} 缺失或仍为占位值，请填写真实配置`
    );
  }
  return val;
}

function normalizeRawKeyBody(raw: string): string {
  return raw
    .replace(/\\n/g, '')
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
}

function wrapPem(body: string, label: string): string {
  const chunks = body.match(/.{1,64}/g) ?? [body];
  return `-----BEGIN ${label}-----\n${chunks.join('\n')}\n-----END ${label}-----`;
}

/**
 * Validate and auto-detect whether a raw/PEM private key is PKCS#1 or PKCS#8.
 * Gives clear actionable errors instead of cryptic OpenSSL `error:1E08010C:DECODER routines::unsupported`.
 */
function parseAndDetectPrivateKey(raw: string): {
  keyBody: string;
  keyType: 'PKCS1' | 'PKCS8';
  keyObject: crypto.KeyObject;
} {
  const keyBody = normalizeRawKeyBody(raw);

  if (keyBody.startsWith('MIIBIj')) {
    throw new AlipayConfigError(
      'ALIPAY_PRIVATE_KEY_IS_PUBLIC',
      'ALIPAY_PRIVATE_KEY 当前以 MIIBIj 开头，这是公钥而非应用私钥；请改填完整的 2048 位 RSA2 应用私钥（通常以 MIIE 开头，约 1600 字符，PKCS#1 与 PKCS#8 均可自动识别）'
    );
  }
  if (keyBody.length < 500) {
    throw new AlipayConfigError(
      'ALIPAY_PRIVATE_KEY_TRUNCATED',
      `ALIPAY_PRIVATE_KEY 长度仅 ${keyBody.length} 字符，疑似复制不完整或被换行截断（完整的 2048 位应用私钥约 1600~1700 字符，请整理为单行填入 .env）`
    );
  }

  try {
    const keyObject = crypto.createPrivateKey(wrapPem(keyBody, 'RSA PRIVATE KEY'));
    return { keyBody, keyType: 'PKCS1', keyObject };
  } catch {
    // Try PKCS#8 next
  }

  try {
    const keyObject = crypto.createPrivateKey(wrapPem(keyBody, 'PRIVATE KEY'));
    return { keyBody, keyType: 'PKCS8', keyObject };
  } catch {
    throw new AlipayConfigError(
      'ALIPAY_PRIVATE_KEY_INVALID',
      'ALIPAY_PRIVATE_KEY 无法解析为有效的 RSA PKCS#1 或 PKCS#8 私钥，请重新完整复制应用私钥并确保为单行 Base64 字符串'
    );
  }
}

function parseAndValidatePublicKey(raw: string, appPrivateKeyObj: crypto.KeyObject): string {
  const keyBody = normalizeRawKeyBody(raw);

  if (keyBody.length < 200) {
    throw new AlipayConfigError(
      'ALIPAY_PUBLIC_KEY_TRUNCATED',
      `ALIPAY_PUBLIC_KEY 长度仅 ${keyBody.length} 字符，疑似复制不完整或被换行截断（完整的 2048 位支付宝公钥约 392 字符，请完整复制到单行填入 .env）`
    );
  }

  let publicKeyObj: crypto.KeyObject;
  try {
    publicKeyObj = crypto.createPublicKey(wrapPem(keyBody, 'PUBLIC KEY'));
  } catch {
    throw new AlipayConfigError(
      'ALIPAY_PUBLIC_KEY_INVALID',
      'ALIPAY_PUBLIC_KEY 无法解析为有效的 RSA 公钥，请从支付宝开放平台完整复制「支付宝公钥」（注意不是应用公钥，且需为完整单行 Base64）'
    );
  }

  // Guard against the #1 Alipay integration mistake: pasting App Public Key instead of Alipay Public Key
  const derivedAppPubDer = crypto
    .createPublicKey(appPrivateKeyObj)
    .export({ type: 'spki', format: 'der' });
  const configuredPubDer = publicKeyObj.export({ type: 'spki', format: 'der' });
  if (derivedAppPubDer.equals(configuredPubDer)) {
    throw new AlipayConfigError(
      'ALIPAY_PUBLIC_KEY_IS_APP_PUBLIC_KEY',
      'ALIPAY_PUBLIC_KEY 与 ALIPAY_PRIVATE_KEY 属于同一对密钥：你误填了「应用公钥」，请改填支付宝开放平台「接口加签方式 → 查看支付宝公钥」里由支付宝生成的「支付宝公钥」'
    );
  }

  return keyBody;
}

/**
 * Load sandbox credentials strictly from `<PROJECT_ROOT>/.alipay-sandbox.json`.
 * Uses `appIds[0].appPrivatePkcsKey` (PKCS#1) for Node.js SDK without any format rewriting.
 */
function tryLoadSandboxJsonFile(): AlipayRuntimeConfig | null {
  const filePath = path.join(PROJECT_ROOT, '.alipay-sandbox.json');
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AlipayConfigError(
      'ALIPAY_SANDBOX_UNSAFE_FILE',
      '.alipay-sandbox.json 必须是普通文件，拒绝读取符号链接或非常规文件'
    );
  }

  let parsed: SandboxJsonPayload;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as SandboxJsonPayload;
  } catch {
    throw new AlipayConfigError(
      'ALIPAY_SANDBOX_PARSE_ERROR',
      '.alipay-sandbox.json JSON 格式无效，请检查沙箱配置文件'
    );
  }

  const firstApp = parsed.appIds?.[0];
  const appId = rejectPlaceholder(nonEmpty(firstApp?.appId), 'appIds[0].appId');
  // Node.js alipay-sdk uses PKCS#1 (`appPrivatePkcsKey`), NEVER rewriting or adding PEM wrappers
  const privateKey = rejectPlaceholder(
    nonEmpty(firstApp?.appPrivatePkcsKey),
    'appIds[0].appPrivatePkcsKey'
  );
  const alipayPublicKey = rejectPlaceholder(
    nonEmpty(firstApp?.alipayPublicKey),
    'appIds[0].alipayPublicKey'
  );
  const sellerId = rejectPlaceholder(
    nonEmpty(parsed.sandboxAccounts?.partner?.userId),
    'sandboxAccounts.partner.userId'
  );
  const sellerEmail = nonEmpty(parsed.sandboxAccounts?.partner?.email) || undefined;

  return {
    mode: 'sandbox',
    source: 'sandbox_json',
    appId,
    privateKey,
    keyType: 'PKCS1',
    alipayPublicKey,
    gateway: ALIPAY_SANDBOX_GATEWAY,
    sellerId,
    sellerEmail,
    returnUrl: getDefaultReturnUrl(),
    notifyUrl: getValidatedNotifyUrl(),
  };
}

function loadEnvAlipayConfig(mode: 'sandbox' | 'production'): AlipayRuntimeConfig {
  const appId = nonEmpty(env.ALIPAY_APP_ID);
  const privateKey = nonEmpty(env.ALIPAY_PRIVATE_KEY);
  const alipayPublicKey = nonEmpty(env.ALIPAY_PUBLIC_KEY);
  const sellerId = nonEmpty(env.ALIPAY_SELLER_ID) || undefined;
  const sellerEmail = nonEmpty(env.ALIPAY_SELLER_EMAIL) || undefined;

  if (!appId || !privateKey || !alipayPublicKey) {
    throw new AlipayConfigError(
      'ALIPAY_CONFIG_MISSING',
      mode === 'sandbox'
        ? '尚未配置支付宝沙箱凭据：请在项目根目录放置 .alipay-sandbox.json，或在 .env 中填写 ALIPAY_APP_ID、ALIPAY_PRIVATE_KEY（PKCS#1 原始串）、ALIPAY_PUBLIC_KEY 与 ALIPAY_SELLER_ID。'
        : '尚未配置支付宝生产凭据：请在 .env 中配置 ALIPAY_APP_ID、ALIPAY_PRIVATE_KEY（PKCS#1 原始串）、ALIPAY_PUBLIC_KEY 及 ALIPAY_SELLER_ID。'
    );
  }

  rejectPlaceholder(appId, 'ALIPAY_APP_ID');
  rejectPlaceholder(privateKey, 'ALIPAY_PRIVATE_KEY');
  rejectPlaceholder(alipayPublicKey, 'ALIPAY_PUBLIC_KEY');

  const detectedPrivateKey = parseAndDetectPrivateKey(privateKey);
  const validatedPublicKey = parseAndValidatePublicKey(alipayPublicKey, detectedPrivateKey.keyObject);

  if (!sellerId && !sellerEmail) {
    throw new AlipayConfigError(
      'ALIPAY_SELLER_MISSING',
      '请配置 ALIPAY_SELLER_ID（合作伙伴 PID）或 ALIPAY_SELLER_EMAIL，用于异步通知和交易归属校验'
    );
  }

  const configuredGateway = nonEmpty(env.ALIPAY_GATEWAY);
  const gateway =
    mode === 'production'
      ? configuredGateway || ALIPAY_PRODUCTION_GATEWAY
      : configuredGateway || ALIPAY_SANDBOX_GATEWAY;

  // Guard against accidental production gateway during sandbox mode
  if (mode === 'sandbox' && gateway === ALIPAY_PRODUCTION_GATEWAY) {
    throw new AlipayConfigError(
      'ALIPAY_GATEWAY_MISMATCH',
      '当前为 sandbox 模式，禁止使用生产网关 openapi.alipay.com；如需切换生产请设置 ALIPAY_MODE=production'
    );
  }

  return {
    mode,
    source: 'env',
    appId,
    privateKey: detectedPrivateKey.keyBody,
    keyType: detectedPrivateKey.keyType,
    alipayPublicKey: validatedPublicKey,
    gateway,
    sellerId,
    sellerEmail,
    returnUrl: getDefaultReturnUrl(),
    notifyUrl: getValidatedNotifyUrl(),
  };
}

/**
 * Load active Alipay runtime configuration. Fails explicitly when missing or invalid
 * without ever falling back to example values, mock success, or another environment.
 */
export function loadAlipayRuntimeConfig(): AlipayRuntimeConfig {
  if (env.ALIPAY_MODE === 'sandbox') {
    const sandboxJson = tryLoadSandboxJsonFile();
    if (sandboxJson) {
      return sandboxJson;
    }
    return loadEnvAlipayConfig('sandbox');
  }
  return loadEnvAlipayConfig('production');
}

/**
 * Locate runtime config matching an incoming notification / return `app_id`.
 * Never trusts notification payload to construct keys; strictly matches local runtime config.
 */
export function findAlipayConfigByAppId(appId: string): AlipayRuntimeConfig | null {
  const trimmed = nonEmpty(appId);
  if (!trimmed) return null;
  try {
    const active = loadAlipayRuntimeConfig();
    return active.appId === trimmed ? active : null;
  } catch {
    return null;
  }
}

/**
 * Build a verified AlipaySdk instance with `camelcase: false` so all Alipay OpenAPI
 * response keys strictly match official snake_case contracts (`trade_status`, `fund_change`, etc.).
 */
export function createAlipaySdk(config: AlipayRuntimeConfig): AlipaySdk {
  return new AlipaySdk({
    appId: config.appId,
    privateKey: config.privateKey,
    alipayPublicKey: config.alipayPublicKey,
    gateway: config.gateway,
    signType: 'RSA2',
    keyType: config.keyType,
    camelcase: false,
    timeout: 10_000,
  });
}

/**
 * Non-sensitive runtime status summary safe to expose to the frontend storefront.
 */
export function getPublicAlipayStatus(): AlipayRuntimeStatusDTO {
  const returnUrl = getDefaultReturnUrl();
  const hasNotifyUrl = env.ALIPAY_NOTIFY_URL.trim().length > 0;
  const mobileWapEnabled = env.ALIPAY_MOBILE_WAP_ENABLED;
  try {
    const cfg = loadAlipayRuntimeConfig();
    return {
      configured: true,
      mode: cfg.mode,
      source: cfg.source,
      returnUrl: cfg.returnUrl,
      hasNotifyUrl: Boolean(cfg.notifyUrl),
      mobileWapEnabled,
    };
  } catch (err) {
    return {
      configured: false,
      mode: env.ALIPAY_MODE,
      source: 'unconfigured',
      returnUrl,
      hasNotifyUrl,
      mobileWapEnabled,
      missingMessage: err instanceof Error ? err.message : '支付宝配置尚未就绪',
    };
  }
}
