import crypto from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  AlipayClientHint,
  AlipayPayChannel,
  AlipayPayLaunchDTO,
  AlipayQueryResultDTO,
  AlipayTradeBusinessState,
  AuthUser,
  OrderDTO,
  OrderRefundDTO,
} from '../../../shared/types.js';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import { isAllowedCorsOrigin } from '../security/origin.js';
import {
  AlipayConfigError,
  type AlipayRuntimeConfig,
  createAlipaySdk,
  findAlipayConfigByAppId,
  loadAlipayRuntimeConfig,
} from './alipayConfig.js';
import {
  OrderError,
  assertOrderAccess,
  fetchDeliveredKeys,
  fetchOrderRefunds,
  mapOrderRow,
  markOrderPaidAndDeliverByAlipay,
  releasePendingOrderRecord,
} from './orderService.js';
import { recordAuditLog } from './authService.js';
import { fetchOrderEmailNotification } from './emailService.js';

export class AlipayServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/**
 * Format integer cents to exact two-decimal yuan string (e.g., 4900 -> "49.00").
 */
export function centsToYuanText(cents: number): string {
  const safe = Math.round(cents);
  const whole = Math.floor(safe / 100);
  const frac = String(safe % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

/**
 * Normalize an amount text into canonical two-decimal yuan string without floating-point arithmetic.
 */
export function normalizeAmountText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = text.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  return `${BigInt(match[1]).toString()}.${(match[2] ?? '').padEnd(2, '0')}`;
}

export function amountEquals(expected: unknown, actual: unknown): boolean {
  const a = normalizeAmountText(expected);
  const b = normalizeAmountText(actual);
  return a !== null && a === b;
}

/**
 * Alipay standard timestamp formatter: yyyy-MM-dd HH:mm:ss (never ISO 8601).
 */
export function formatAlipayTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function mapAlipayTradeStatus(tradeStatus: unknown): AlipayTradeBusinessState {
  switch (tradeStatus) {
    case 'TRADE_SUCCESS':
    case 'TRADE_FINISHED':
      return 'PAID';
    case 'WAIT_BUYER_PAY':
      return 'PENDING_PAYMENT';
    case 'TRADE_CLOSED':
      return 'CLOSED';
    default:
      return 'UNKNOWN';
  }
}

export function isPaidTradeNotification(params: Record<string, string>): boolean {
  const paidStatus =
    params.trade_status === 'TRADE_SUCCESS' || params.trade_status === 'TRADE_FINISHED';
  return paidStatus && !params.out_biz_no && !params.gmt_refund && !params.refund_fee;
}

export function expectedSellerMatches(
  config: AlipayRuntimeConfig,
  sellerId?: string,
  sellerEmail?: string
): boolean {
  if (config.sellerId && sellerId && sellerId === config.sellerId) {
    return true;
  }
  if (config.sellerEmail && sellerEmail && sellerEmail === config.sellerEmail) {
    return true;
  }
  return false;
}

function sanitizeAlipayParams(params: Record<string, unknown>): Record<string, unknown> {
  const { sign: _sign, ...rest } = params;
  return rest;
}

function buildRefundRequestNo(orderNo: string): string {
  return `RF-${orderNo}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

const MOBILE_UA_RE =
  /Android|iPhone|iPod|HarmonyOS|OpenHarmony|Windows Phone|webOS|BlackBerry|IEMobile|Opera Mini|Mobile/i;

export function isMobileUserAgent(userAgent?: string | null): boolean {
  if (!userAgent) return false;
  return MOBILE_UA_RE.test(userAgent);
}

export function resolveAlipayPayChannel(input: {
  clientType?: AlipayClientHint;
  userAgent?: string | null;
  mobileWapEnabled: boolean;
}): AlipayPayChannel {
  if (!input.mobileWapEnabled) return 'page';
  if (input.clientType === 'pc') return 'page';
  if (input.clientType === 'mobile') return 'wap';
  return isMobileUserAgent(input.userAgent) ? 'wap' : 'page';
}

export function buildAlipayWapQuitUrl(returnUrl: string): string {
  try {
    return new URL('/manage-orders?tab=pending', returnUrl).toString();
  } catch {
    return returnUrl;
  }
}

/**
 * Aligns Alipay `return_url` (and derived `quit_url`) with the caller's browser origin when that
 * origin is strictly trusted by `isAllowedCorsOrigin` (e.g. `localhost:3000` vs `127.0.0.1:3000`
 * in local dev, or multi-origin deployments), preventing Cookie/sessionStorage splits on return.
 */
export function resolveEffectiveReturnUrl(input: {
  configuredReturnUrl: string;
  requestOrigin?: string;
  configuredOrigins: string;
  nodeEnv: string;
  requestProtocol?: string;
  requestHost?: string;
}): string {
  const origin = input.requestOrigin?.trim();
  if (!origin) return input.configuredReturnUrl;

  const allowed = isAllowedCorsOrigin({
    origin,
    configuredOrigins: input.configuredOrigins,
    nodeEnv: input.nodeEnv,
    requestProtocol: input.requestProtocol,
    requestHost: input.requestHost,
  });
  if (!allowed) return input.configuredReturnUrl;

  try {
    const base = new URL(input.configuredReturnUrl);
    const reqOriginUrl = new URL(origin);
    return `${reqOriginUrl.origin}${base.pathname}${base.search}`;
  } catch {
    return input.configuredReturnUrl;
  }
}

/**
 * 1. Alipay Web / Mobile WAP Pay launcher
 * - Desktop (`page`): calls `alipay.trade.page.pay` (`FAST_INSTANT_TRADE_PAY`) via POST HTML Form.
 * - Mobile (`wap`): calls `alipay.trade.wap.pay` (`QUICK_WAP_WAY` + `quit_url`), returning both
 *   signed GET redirect URL (triggers native Alipay App launch cleanly without form-resubmission prompts)
 *   and POST HTML Form fallback.
 * Includes `returnUrl` by default and conditionally includes `notifyUrl` only when configured.
 */
export async function createAlipayPagePay(input: {
  orderNo: string;
  querySecret?: string;
  user?: AuthUser;
  clientType?: AlipayClientHint;
  userAgent?: string | null;
  requestOrigin?: string;
  requestProtocol?: string;
  requestHost?: string;
}): Promise<AlipayPayLaunchDTO> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
    [normalizedOrderNo]
  );
  const orderRow = rows[0];
  if (!orderRow) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
  }

  await assertOrderAccess(orderRow, { querySecret: input.querySecret, user: input.user });

  if (orderRow.status === 'delivered' || orderRow.status === 'paid') {
    throw new OrderError(409, 'ORDER_ALREADY_PAID', '该订单已完成支付，无需重复拉起收银台');
  }
  if (orderRow.status !== 'pending_payment') {
    throw new OrderError(409, 'ORDER_CLOSED', '该订单已关闭或超时，请重新下单');
  }
  if (new Date(orderRow.expires_at).getTime() < Date.now()) {
    throw new OrderError(409, 'ORDER_EXPIRED', '该订单已超过支付时限，请重新下单');
  }

  const config = loadAlipayRuntimeConfig();
  const alipaySdk = createAlipaySdk(config);
  const effectiveReturnUrl = resolveEffectiveReturnUrl({
    configuredReturnUrl: config.returnUrl,
    requestOrigin: input.requestOrigin,
    configuredOrigins: env.CLIENT_ORIGIN,
    nodeEnv: env.NODE_ENV,
    requestProtocol: input.requestProtocol,
    requestHost: input.requestHost,
  });
  const payChannel = resolveAlipayPayChannel({
    clientType: input.clientType,
    userAgent: input.userAgent,
    mobileWapEnabled: env.ALIPAY_MOBILE_WAP_ENABLED,
  });

  const totalAmountText = centsToYuanText(Number(orderRow.total_amount_cents));
  const subject = `${String(orderRow.product_name_snapshot)} x${Number(orderRow.quantity)}`.slice(
    0,
    120
  );
  const timeExpire = formatAlipayTimestamp(new Date(orderRow.expires_at));

  if (payChannel === 'wap') {
    const quitUrl = buildAlipayWapQuitUrl(effectiveReturnUrl);
    const requestOptions: {
      returnUrl: string;
      notifyUrl?: string;
      bizContent: Record<string, string>;
    } = {
      returnUrl: effectiveReturnUrl,
      bizContent: {
        out_trade_no: normalizedOrderNo,
        total_amount: totalAmountText,
        subject,
        product_code: 'QUICK_WAP_WAY',
        quit_url: quitUrl,
        time_expire: timeExpire,
      },
    };

    if (config.notifyUrl) {
      requestOptions.notifyUrl = config.notifyUrl;
    }

    const paymentUrl = alipaySdk.pageExec('alipay.trade.wap.pay', 'GET', requestOptions);
    const paymentHtml = alipaySdk.pageExec('alipay.trade.wap.pay', 'POST', requestOptions);

    return {
      orderNo: normalizedOrderNo,
      payChannel: 'wap',
      paymentHtml,
      paymentUrl,
      returnUrl: effectiveReturnUrl,
      quitUrl,
      mode: config.mode,
    };
  }

  const requestOptions: {
    returnUrl: string;
    notifyUrl?: string;
    bizContent: Record<string, string>;
  } = {
    returnUrl: effectiveReturnUrl,
    bizContent: {
      out_trade_no: normalizedOrderNo,
      total_amount: totalAmountText,
      subject,
      product_code: 'FAST_INSTANT_TRADE_PAY',
      time_expire: timeExpire,
    },
  };

  // Omit notifyUrl completely when not configured (never pass empty string, null, or placeholder)
  if (config.notifyUrl) {
    requestOptions.notifyUrl = config.notifyUrl;
  }

  const paymentHtml = alipaySdk.pageExec('alipay.trade.page.pay', 'POST', requestOptions);

  return {
    orderNo: normalizedOrderNo,
    payChannel: 'page',
    paymentHtml,
    returnUrl: effectiveReturnUrl,
    mode: config.mode,
  };
}

export const createAlipayPay = createAlipayPagePay;

/**
 * 2. `alipay.trade.query` — Active payment confirmation & reconciliation
 * Explicitly maps trade_status; never treats WAIT_BUYER_PAY or UNKNOWN as HTTP 500 or PAID.
 * Verifies out_trade_no, total_amount, and seller ownership before delivering card keys.
 */
export async function queryAlipayAndSyncOrder(input: {
  orderNo: string;
  querySecret?: string;
  user?: AuthUser;
  bypassOwnershipCheck?: boolean;
  ipAddress?: string;
}): Promise<AlipayQueryResultDTO> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
    [normalizedOrderNo]
  );
  const orderRow = rows[0];
  if (!orderRow) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
  }

  if (!input.bypassOwnershipCheck) {
    await assertOrderAccess(orderRow, { querySecret: input.querySecret, user: input.user });
  }

  // Already delivered locally -> return authoritative DB state immediately
  if (orderRow.status === 'delivered' || orderRow.status === 'refunded') {
    const orderId = Number(orderRow.id);
    const [keys, emailNotif] = await Promise.all([
      fetchDeliveredKeys(pool, orderId),
      fetchOrderEmailNotification(orderId),
    ]);
    return {
      orderNo: normalizedOrderNo,
      businessState: 'PAID',
      alipayTradeStatus: 'TRADE_SUCCESS',
      alipayTradeNo: orderRow.payment_trade_no ? String(orderRow.payment_trade_no) : null,
      order: mapOrderRow(orderRow, keys, undefined, emailNotif),
      message: '订单已确认支付并完成自动发货',
    };
  }

  const config = loadAlipayRuntimeConfig();
  const alipaySdk = createAlipaySdk(config);

  const result = await alipaySdk.exec(
    'alipay.trade.query',
    {
      bizContent: {
        out_trade_no: normalizedOrderNo,
      },
    },
    { validateSign: true }
  );

  if (result.code !== '10000') {
    // ACQ.TRADE_NOT_EXIST means buyer hasn't logged in / initiated trade on Alipay cashier yet
    if (result.sub_code === 'ACQ.TRADE_NOT_EXIST') {
      return {
        orderNo: normalizedOrderNo,
        businessState: 'PENDING_PAYMENT',
        alipayTradeStatus: null,
        alipayTradeNo: null,
        order: mapOrderRow(orderRow),
        message: '交易不存在',
      };
    }

    return {
      orderNo: normalizedOrderNo,
      businessState: 'UNKNOWN',
      alipayTradeStatus: null,
      alipayTradeNo: null,
      order: mapOrderRow(orderRow),
      message: `支付宝查询返回待确认状态（${result.sub_code || result.code}），请稍后重试查询`,
    };
  }

  const tradeStatus = typeof result.trade_status === 'string' ? result.trade_status : null;
  const alipayTradeNo = typeof result.trade_no === 'string' ? result.trade_no : null;
  const businessState = mapAlipayTradeStatus(tradeStatus);

  if (businessState === 'PAID') {
    const expectedAmount = centsToYuanText(Number(orderRow.total_amount_cents));
    if (result.out_trade_no !== normalizedOrderNo || !amountEquals(expectedAmount, result.total_amount)) {
      throw new AlipayServiceError(
        409,
        'ALIPAY_AMOUNT_MISMATCH',
        '支付宝返回订单号或金额与商户本地订单不一致，已拦截自动发货'
      );
    }
    if (result.buyer_user_id && config.sellerId && result.seller_id && result.seller_id !== config.sellerId) {
      throw new AlipayServiceError(
        409,
        'ALIPAY_SELLER_MISMATCH',
        '支付宝返回收款方与当前商户配置不一致，已拦截自动发货'
      );
    }

    const delivered = await markOrderPaidAndDeliverByAlipay({
      orderNo: normalizedOrderNo,
      alipayTradeNo: alipayTradeNo || `ALI-${normalizedOrderNo}`,
      source: 'alipay_query',
      ipAddress: input.ipAddress,
    });

    return {
      orderNo: normalizedOrderNo,
      businessState: 'PAID',
      alipayTradeStatus: tradeStatus,
      alipayTradeNo,
      order: delivered.order,
      message: '经支付宝服务端交易查询核验已支付，系统已完成自动发货',
    };
  }

  if (businessState === 'CLOSED') {
    const closed = await releasePendingOrderRecord(normalizedOrderNo, 'cancelled');
    return {
      orderNo: normalizedOrderNo,
      businessState: 'CLOSED',
      alipayTradeStatus: tradeStatus,
      alipayTradeNo,
      order: closed.order,
      message: '支付宝交易已关闭，预占卡密库存已释放',
    };
  }

  if (businessState === 'PENDING_PAYMENT') {
    return {
      orderNo: normalizedOrderNo,
      businessState: 'PENDING_PAYMENT',
      alipayTradeStatus: tradeStatus,
      alipayTradeNo,
      order: mapOrderRow(orderRow),
      message: '交易不存在',
    };
  }

  return {
    orderNo: normalizedOrderNo,
    businessState: 'UNKNOWN',
    alipayTradeStatus: tradeStatus,
    alipayTradeNo,
    order: mapOrderRow(orderRow),
    message: '当前交易状态未知，尚未确认支付成功，请稍后重试查询',
  };
}

/**
 * 3. `POST /api/alipay/notify` — Async Form Notification Verification & Persistent Idempotency
 * Returns exact plain text `'success'` or `'fail'` as required by Alipay.
 */
export async function handleAlipayAsyncNotify(
  rawBody: Record<string, unknown>,
  ipAddress: string
): Promise<'success' | 'fail'> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawBody ?? {})) {
    if (v !== undefined && v !== null) {
      params[k] = Array.isArray(v) ? String(v[0]) : String(v);
    }
  }

  try {
    const config = findAlipayConfigByAppId(params.app_id);
    if (!config) {
      console.warn('[AlipayNotify] App config not matched:', sanitizeAlipayParams(params));
      return 'fail';
    }

    const alipaySdk = createAlipaySdk(config);
    if (typeof alipaySdk.checkNotifySignV2 !== 'function') {
      throw new Error('alipay-sdk does not expose checkNotifySignV2');
    }

    const signOk = alipaySdk.checkNotifySignV2(params);
    if (!signOk) {
      console.warn('[AlipayNotify] Signature verification failed:', sanitizeAlipayParams(params));
      return 'fail';
    }

    const outTradeNo = (params.out_trade_no || '').trim().toUpperCase();
    const notifyId = (params.notify_id || '').trim();
    const tradeNo = (params.trade_no || '').trim();
    const tradeStatus = (params.trade_status || '').trim();

    if (!outTradeNo || !notifyId) {
      console.warn('[AlipayNotify] Missing out_trade_no or notify_id:', sanitizeAlipayParams(params));
      return 'fail';
    }

    const [orderRows] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
      [outTradeNo]
    );
    const orderRow = orderRows[0];
    if (!orderRow) {
      console.warn('[AlipayNotify] Local order not found:', sanitizeAlipayParams(params));
      return 'fail';
    }

    // Strict business checks against runtime config & local order (fixed-decimal comparison)
    const expectedAmount = centsToYuanText(Number(orderRow.total_amount_cents));
    const businessOk =
      params.app_id === config.appId &&
      outTradeNo === String(orderRow.order_no) &&
      amountEquals(expectedAmount, params.total_amount) &&
      expectedSellerMatches(config, params.seller_id, params.seller_email);

    if (!businessOk) {
      console.warn('[AlipayNotify] Business field verification failed:', sanitizeAlipayParams(params));
      return 'fail';
    }

    const isPaidEvent = isPaidTradeNotification(params);
    const isRefundEvent = Boolean(params.out_biz_no || params.gmt_refund || params.refund_fee);
    const eventKind: 'payment' | 'refund' | 'close' | 'other' = isPaidEvent
      ? 'payment'
      : isRefundEvent
        ? 'refund'
        : tradeStatus === 'TRADE_CLOSED'
          ? 'close'
          : 'other';

    // Persistent MySQL idempotency gate via UNIQUE(notify_id)
    const [insRes] = await pool.query<ResultSetHeader>(
      `INSERT IGNORE INTO alipay_notify_events
        (notify_id, notify_type, trade_no, out_trade_no, trade_status, event_kind, raw_params_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        notifyId,
        params.notify_type || '',
        tradeNo,
        outTradeNo,
        tradeStatus,
        eventKind,
        JSON.stringify(sanitizeAlipayParams(params)),
      ]
    );

    if (insRes.affectedRows === 0) {
      // Already processed this exact notify_id -> idempotent success
      return 'success';
    }

    if (isPaidEvent) {
      await markOrderPaidAndDeliverByAlipay({
        orderNo: outTradeNo,
        alipayTradeNo: tradeNo || `ALI-${outTradeNo}`,
        source: 'alipay_notify',
        ipAddress,
      });
    } else {
      // Non-payment events (refund, close, wait) NEVER mark order paid
      await recordAuditLog({
        actorUsername: 'alipay_notify',
        actorRole: 'system',
        action: `ALIPAY_NOTIFY_${eventKind.toUpperCase()}`,
        targetType: 'order',
        targetId: outTradeNo,
        detail: {
          notifyId,
          tradeNo,
          tradeStatus,
          outBizNo: params.out_biz_no ?? null,
          refundFee: params.refund_fee ?? null,
        },
        ipAddress,
      });
      if (tradeStatus === 'TRADE_CLOSED' && !isRefundEvent) {
        await releasePendingOrderRecord(outTradeNo, 'cancelled').catch(() => {});
      }
    }

    return 'success';
  } catch (err) {
    console.warn(
      '[AlipayNotify] Unexpected exception:',
      err instanceof Error ? err.message : err,
      sanitizeAlipayParams(params)
    );
    return 'fail';
  }
}

/**
 * 4. Synchronous Return Verification (`GET /payment/alipay/return` -> `POST /api/alipay/return/verify`)
 * Verifies Alipay return signature FIRST, never trusts return params as payment success,
 * and always triggers server-side `alipay.trade.query` to confirm actual trade state.
 */
export async function verifyAlipayReturnAndSync(
  rawQuery: Record<string, unknown>,
  ipAddress: string
): Promise<AlipayQueryResultDTO> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawQuery ?? {})) {
    if (v !== undefined && v !== null && String(v).length > 0) {
      params[k] = Array.isArray(v) ? String(v[0]) : String(v);
    }
  }

  if (!params.out_trade_no || !params.sign || !params.app_id) {
    throw new AlipayServiceError(
      400,
      'INVALID_RETURN_PARAMS',
      '缺少支付宝同步回跳签名或订单参数，无法核验'
    );
  }

  const config = findAlipayConfigByAppId(params.app_id);
  if (!config) {
    throw new AlipayServiceError(403, 'APP_ID_MISMATCH', '回跳应用标识与当前商户配置不一致');
  }

  const alipaySdk = createAlipaySdk(config);
  const signOk = alipaySdk.checkNotifySignV2(params);
  if (!signOk) {
    throw new AlipayServiceError(403, 'RETURN_SIGN_INVALID', '支付宝同步回跳参数验签失败');
  }

  // Signature passed -> NEVER trust return params alone; actively query Alipay server!
  return queryAlipayAndSyncOrder({
    orderNo: params.out_trade_no,
    bypassOwnershipCheck: true,
    ipAddress,
  });
}

/**
 * 5. `alipay.trade.close` — Close unpaid Alipay trade and release locked card-key inventory.
 */
export async function closeAlipayTradeAndCancelOrder(input: {
  orderNo: string;
  querySecret?: string;
  user?: AuthUser;
  ipAddress: string;
}): Promise<{ order: OrderDTO; remoteClosed: boolean; message: string }> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE order_no = ? LIMIT 1',
    [normalizedOrderNo]
  );
  const orderRow = rows[0];
  if (!orderRow) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
  }

  await assertOrderAccess(orderRow, { querySecret: input.querySecret, user: input.user });

  if (orderRow.status !== 'pending_payment') {
    throw new OrderError(409, 'ORDER_NOT_CANCELLABLE', '当前订单状态不支持关闭');
  }

  let remoteClosed = false;
  let remoteMessage = '已取消本地订单并释放卡密库存';

  // If Alipay config is available, close unpaid trade on Alipay side first
  try {
    const config = loadAlipayRuntimeConfig();
    const alipaySdk = createAlipaySdk(config);
    const closeRes = await alipaySdk.exec(
      'alipay.trade.close',
      {
        bizContent: {
          out_trade_no: normalizedOrderNo,
        },
      },
      { validateSign: true }
    );

    if (closeRes.code === '10000') {
      remoteClosed = true;
      remoteMessage = '已调用支付宝关闭交易并释放预占库存';
    } else if (closeRes.sub_code === 'ACQ.TRADE_NOT_EXIST') {
      remoteMessage = '支付宝侧尚未生成交易，已直接取消本地订单并释放库存';
    } else if (closeRes.sub_code === 'ACQ.TRADE_STATUS_ERROR') {
      // Trade may already have been paid -> run query instead of cancelling!
      const synced = await queryAlipayAndSyncOrder({
        orderNo: normalizedOrderNo,
        bypassOwnershipCheck: true,
        ipAddress: input.ipAddress,
      });
      if (synced.businessState === 'PAID') {
        throw new OrderError(
          409,
          'ORDER_ALREADY_PAID',
          '检测到该订单已在支付宝完成付款，已自动为您发货，无法取消'
        );
      }
    }
  } catch (err) {
    if (err instanceof OrderError) throw err;
    if (!(err instanceof AlipayConfigError)) {
      console.warn('[AlipayClose] Remote close warning:', err instanceof Error ? err.message : err);
    }
  }

  const released = await releasePendingOrderRecord(normalizedOrderNo, 'cancelled');
  await recordAuditLog({
    actorId: input.user?.id ?? null,
    actorUsername: input.user?.username ?? String(orderRow.contact_email),
    actorRole: input.user?.role ?? 'guest',
    action: 'ORDER_CLOSED_AND_CANCELLED',
    targetType: 'order',
    targetId: normalizedOrderNo,
    detail: { remoteClosed },
    ipAddress: input.ipAddress,
  });

  return {
    order: released.order,
    remoteClosed,
    message: remoteMessage,
  };
}

/**
 * 6. `alipay.trade.refund` — Idempotent Admin Refund with strict fixed-decimal cap & `out_request_no` reuse.
 */
export async function refundAlipayOrder(input: {
  orderNo: string;
  refundAmountCents: number;
  refundReason: string;
  outRequestNo?: string;
  admin: AuthUser;
  ipAddress: string;
}): Promise<{ refund: OrderRefundDTO; order: OrderDTO; message: string }> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  if (!Number.isInteger(input.refundAmountCents) || input.refundAmountCents <= 0) {
    throw new AlipayServiceError(400, 'INVALID_REFUND_AMOUNT', '退款金额必须大于 0.01 元');
  }

  // Reserve/validate refund record inside MySQL transaction BEFORE calling Alipay
  const prep = await withTransaction(async (conn) => {
    const [orderRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM orders WHERE order_no = ? LIMIT 1 FOR UPDATE',
      [normalizedOrderNo]
    );
    const orderRow = orderRows[0];
    if (!orderRow) {
      throw new OrderError(404, 'ORDER_NOT_FOUND', '订单不存在');
    }
    if (!['paid', 'delivered', 'refunded'].includes(String(orderRow.status))) {
      throw new AlipayServiceError(409, 'ORDER_NOT_REFUNDABLE', '仅已支付订单支持发起支付宝退款');
    }

    const orderId = Number(orderRow.id);
    const totalCents = Number(orderRow.total_amount_cents);

    // Check if retrying an existing out_request_no
    if (input.outRequestNo && input.outRequestNo.trim().length > 0) {
      const reqNo = input.outRequestNo.trim();
      const [existingRefunds] = await conn.query<RowDataPacket[]>(
        'SELECT * FROM order_refunds WHERE out_request_no = ? AND order_id = ? LIMIT 1 FOR UPDATE',
        [reqNo, orderId]
      );
      if (existingRefunds.length > 0) {
        const ref = existingRefunds[0];
        if (Number(ref.refund_amount_cents) !== input.refundAmountCents) {
          throw new AlipayServiceError(
            409,
            'REFUND_RETRY_PARAM_MISMATCH',
            '复用同一退款请求号重试时，退款金额必须与原请求完全一致'
          );
        }
        return {
          orderId,
          orderRow,
          outRequestNo: reqNo,
          refundId: Number(ref.id),
          alreadySucceeded: ref.status === 'success',
        };
      }
    }

    // Verify cumulative (succeeded + pending) refunds never exceed paid order total
    const [sumRows] = await conn.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(refund_amount_cents), 0) AS committed_cents
       FROM order_refunds
       WHERE order_id = ? AND status IN ('pending', 'success')`,
      [orderId]
    );
    const committedCents = Number(sumRows[0]?.committed_cents ?? 0);
    if (committedCents + input.refundAmountCents > totalCents) {
      throw new AlipayServiceError(
        409,
        'REFUND_EXCEEDS_ORDER_TOTAL',
        `累计退款金额不能超过订单实付总额（当前剩余可退 ${centsToYuanText(
          Math.max(0, totalCents - committedCents)
        )} 元）`
      );
    }

    const outRequestNo =
      input.outRequestNo?.trim() || buildRefundRequestNo(normalizedOrderNo);

    const [ins] = await conn.query<ResultSetHeader>(
      `INSERT INTO order_refunds
        (order_id, order_no, out_request_no, trade_no, refund_amount_cents, refund_reason, status, operator_username)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [
        orderId,
        normalizedOrderNo,
        outRequestNo,
        orderRow.payment_trade_no ?? null,
        input.refundAmountCents,
        input.refundReason.slice(0, 250),
        input.admin.username,
      ]
    );

    return {
      orderId,
      orderRow,
      outRequestNo,
      refundId: ins.insertId,
      alreadySucceeded: false,
    };
  });

  if (prep.alreadySucceeded) {
    const refunds = await fetchOrderRefunds(prep.orderId);
    const matched = refunds.find((r) => r.outRequestNo === prep.outRequestNo)!;
    return {
      refund: matched,
      order: mapOrderRow(prep.orderRow, undefined, refunds),
      message: '该退款请求号已成功退款（幂等返回）',
    };
  }

  const config = loadAlipayRuntimeConfig();
  const alipaySdk = createAlipaySdk(config);

  const refundAmountText = centsToYuanText(input.refundAmountCents);
  const res = await alipaySdk.exec(
    'alipay.trade.refund',
    {
      bizContent: {
        out_trade_no: normalizedOrderNo,
        refund_amount: refundAmountText,
        refund_reason: input.refundReason.slice(0, 250) || '管理员后台发起退款',
        out_request_no: prep.outRequestNo,
      },
    },
    { validateSign: true }
  );

  if (res.code !== '10000') {
    await pool.query(
      `UPDATE order_refunds SET status = 'failed', alipay_refund_status = ? WHERE id = ?`,
      [String(res.sub_code || res.code).slice(0, 40), prep.refundId]
    );
    throw new AlipayServiceError(
      502,
      String(res.sub_code || 'ALIPAY_REFUND_FAILED'),
      `支付宝退款受理失败：${res.sub_msg || res.msg || res.code}`
    );
  }

  const fundChange = typeof res.fund_change === 'string' ? res.fund_change : null;
  const alipayTradeNo = typeof res.trade_no === 'string' ? res.trade_no : null;

  // Per contract: ONLY fund_change === 'Y' immediately confirms fund movement;
  // otherwise keep pending and confirm with alipay.trade.fastpay.refund.query!
  if (fundChange === 'Y') {
    await finalizeRefundSuccess(prep.orderId, prep.refundId, alipayTradeNo, 'Y', 'REFUND_SUCCESS');
  } else {
    await pool.query(
      `UPDATE order_refunds
       SET trade_no = COALESCE(trade_no, ?), fund_change = ?
       WHERE id = ?`,
      [alipayTradeNo, fundChange, prep.refundId]
    );
  }

  await recordAuditLog({
    actorId: input.admin.id,
    actorUsername: input.admin.username,
    actorRole: input.admin.role,
    action: 'ALIPAY_REFUND_REQUESTED',
    targetType: 'order',
    targetId: normalizedOrderNo,
    detail: {
      outRequestNo: prep.outRequestNo,
      refundAmountYuan: refundAmountText,
      fundChange,
    },
    ipAddress: input.ipAddress,
  });

  const [freshOrderRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE id = ? LIMIT 1',
    [prep.orderId]
  );
  const refunds = await fetchOrderRefunds(prep.orderId);
  const matched = refunds.find((r) => r.id === prep.refundId)!;

  return {
    refund: matched,
    order: mapOrderRow(freshOrderRows[0], undefined, refunds),
    message:
      fundChange === 'Y'
        ? `退款 ${refundAmountText} 元已资金到账（fund_change=Y）`
        : `支付宝已受理退款请求（${prep.outRequestNo}），当前 fund_change=${fundChange ?? '空'}，请至少等待 10 秒后点击「退款查询」确认最终结果`,
  };
}

/**
 * 7. `alipay.trade.fastpay.refund.query` — Confirm refund status using `out_request_no`.
 * Only `refund_status === 'REFUND_SUCCESS'` confirms refund completion.
 */
export async function queryAlipayRefundStatus(input: {
  orderNo: string;
  outRequestNo: string;
  admin: AuthUser;
  ipAddress: string;
}): Promise<{ refund: OrderRefundDTO; order: OrderDTO; message: string }> {
  const normalizedOrderNo = input.orderNo.trim().toUpperCase();
  const outRequestNo = input.outRequestNo.trim();

  const [refundRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM order_refunds WHERE order_no = ? AND out_request_no = ? LIMIT 1',
    [normalizedOrderNo, outRequestNo]
  );
  const refRow = refundRows[0];
  if (!refRow) {
    throw new AlipayServiceError(404, 'REFUND_NOT_FOUND', '未找到对应的退款请求记录');
  }

  const config = loadAlipayRuntimeConfig();
  const alipaySdk = createAlipaySdk(config);

  const res = await alipaySdk.exec(
    'alipay.trade.fastpay.refund.query',
    {
      bizContent: {
        out_trade_no: normalizedOrderNo,
        out_request_no: outRequestNo,
      },
    },
    { validateSign: true }
  );

  if (res.code !== '10000') {
    throw new AlipayServiceError(
      502,
      String(res.sub_code || 'ALIPAY_REFUND_QUERY_FAILED'),
      `支付宝退款查询失败：${res.sub_msg || res.msg || res.code}`
    );
  }

  const refundStatus = typeof res.refund_status === 'string' ? res.refund_status : null;
  const alipayTradeNo = typeof res.trade_no === 'string' ? res.trade_no : null;

  if (refundStatus === 'REFUND_SUCCESS') {
    await finalizeRefundSuccess(
      Number(refRow.order_id),
      Number(refRow.id),
      alipayTradeNo,
      'Y',
      refundStatus
    );
  } else {
    await pool.query(
      'UPDATE order_refunds SET alipay_refund_status = ? WHERE id = ?',
      [refundStatus || 'PENDING', refRow.id]
    );
  }

  const [freshOrderRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM orders WHERE id = ? LIMIT 1',
    [refRow.order_id]
  );
  const refunds = await fetchOrderRefunds(Number(refRow.order_id));
  const matched = refunds.find((r) => r.id === Number(refRow.id))!;

  return {
    refund: matched,
    order: mapOrderRow(freshOrderRows[0], undefined, refunds),
    message:
      refundStatus === 'REFUND_SUCCESS'
        ? `退款查询确认成功（REFUND_SUCCESS），已同步更新订单退款总额`
        : `支付宝返回当前退款状态：${refundStatus || '处理中'}（建议间隔 10 秒以上再次查询）`,
  };
}

async function finalizeRefundSuccess(
  orderId: number,
  refundId: number,
  tradeNo: string | null,
  fundChange: string,
  alipayRefundStatus: string
): Promise<void> {
  await withTransaction(async (conn) => {
    const [refRows] = await conn.query<RowDataPacket[]>(
      'SELECT * FROM order_refunds WHERE id = ? LIMIT 1 FOR UPDATE',
      [refundId]
    );
    const ref = refRows[0];
    if (!ref || ref.status === 'success') return;

    await conn.query(
      `UPDATE order_refunds
       SET status = 'success',
           trade_no = COALESCE(trade_no, ?),
           fund_change = ?,
           alipay_refund_status = ?
       WHERE id = ?`,
      [tradeNo, fundChange, alipayRefundStatus, refundId]
    );

    const [sumRows] = await conn.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(refund_amount_cents), 0) AS total_refunded
       FROM order_refunds
       WHERE order_id = ? AND status = 'success'`,
      [orderId]
    );
    const totalRefunded = Number(sumRows[0]?.total_refunded ?? 0);

    await conn.query(
      `UPDATE orders
       SET refunded_amount_cents = ?,
           status = CASE WHEN ? >= total_amount_cents THEN 'refunded' ELSE status END
       WHERE id = ?`,
      [totalRefunded, totalRefunded, orderId]
    );
  });
}

/**
 * Helper used by background OrderExpiryWorker when Alipay config is present.
 */
export async function tryReconcileOrderBeforeExpire(orderNo: string): Promise<'PAID' | 'UNPAID'> {
  try {
    loadAlipayRuntimeConfig();
  } catch {
    return 'UNPAID';
  }
  try {
    const res = await queryAlipayAndSyncOrder({
      orderNo,
      bypassOwnershipCheck: true,
    });
    return res.businessState === 'PAID' ? 'PAID' : 'UNPAID';
  } catch {
    return 'UNPAID';
  }
}

export async function tryCloseAlipayTradeOnExpire(orderNo: string): Promise<void> {
  try {
    const config = loadAlipayRuntimeConfig();
    const alipaySdk = createAlipaySdk(config);
    await alipaySdk.exec(
      'alipay.trade.close',
      { bizContent: { out_trade_no: orderNo } },
      { validateSign: true }
    );
  } catch {
    // Ignore when Alipay config is unconfigured or trade was never created on Alipay side
  }
}
