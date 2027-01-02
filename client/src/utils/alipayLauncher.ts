import type { AlipayPayChannel } from '../../../shared/types';

const PENDING_ALIPAY_STORAGE_KEY = 'kv_pending_alipay_return';
const ALIPAY_OVERLAY_ID = 'kv-alipay-form-overlay';
const PENDING_MARKER_MAX_AGE_MS = 30 * 60 * 1000;
const SAME_DOCUMENT_GRACE_MS = 1500;

export const BEFORE_ALIPAY_NAVIGATE_EVENT = 'kv:before-alipay-navigate';
export const ALIPAY_LAUNCH_CANCELLED_EVENT = 'kv:alipay-launch-cancelled';

const MOBILE_UA_RE =
  /Android|iPhone|iPod|HarmonyOS|OpenHarmony|Windows Phone|webOS|BlackBerry|IEMobile|Opera Mini|Mobile/i;
const WECHAT_UA_RE = /MicroMessenger/i;

export interface PendingAlipayMarker {
  orderNo: string;
  ts: number;
}

// Tracks markers written during the current JS document instance (reset on cold reload, preserved on BFCache)
let lastMarkedTsInCurrentDoc = 0;
let sawHiddenSinceMark = false;

export function isWeChatBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return WECHAT_UA_RE.test(navigator.userAgent || '');
}

export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  if (uaData && typeof uaData.mobile === 'boolean') {
    if (uaData.mobile) return true;
  }
  return MOBILE_UA_RE.test(navigator.userAgent || '');
}

export function detectAlipayClientType(): 'mobile' | 'pc' {
  return isMobileBrowser() ? 'mobile' : 'pc';
}

function isSafeHttpUrl(url?: string): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function markPendingAlipayReturn(orderNo: string): void {
  const ts = Date.now();
  lastMarkedTsInCurrentDoc = ts;
  sawHiddenSinceMark = false;
  try {
    sessionStorage.setItem(PENDING_ALIPAY_STORAGE_KEY, JSON.stringify({ orderNo, ts }));
  } catch {
    // Ignore restricted storage environments
  }
}

export function noteDocumentHiddenForAlipayReturn(): void {
  if (lastMarkedTsInCurrentDoc > 0) {
    sawHiddenSinceMark = true;
  }
}

export function didReturnFromHiddenAlipayLaunch(): boolean {
  return sawHiddenSinceMark && peekPendingAlipayReturn() !== null;
}

export function clearPendingAlipayReturn(): void {
  lastMarkedTsInCurrentDoc = 0;
  sawHiddenSinceMark = false;
  try {
    sessionStorage.removeItem(PENDING_ALIPAY_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Non-destructive read of pending Alipay return marker (safe under React StrictMode double-renders).
 */
export function peekPendingAlipayReturn(): PendingAlipayMarker | null {
  try {
    const raw = sessionStorage.getItem(PENDING_ALIPAY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { orderNo?: string; ts?: number };
    if (
      !parsed?.orderNo ||
      typeof parsed.ts !== 'number' ||
      Date.now() - parsed.ts > PENDING_MARKER_MAX_AGE_MS
    ) {
      sessionStorage.removeItem(PENDING_ALIPAY_STORAGE_KEY);
      return null;
    }
    return { orderNo: parsed.orderNo, ts: parsed.ts };
  } catch {
    clearPendingAlipayReturn();
    return null;
  }
}

/**
 * Consumes the pending Alipay return marker once the browser has actually returned from Alipay.
 * Guards against accidentally consuming a marker written milliseconds earlier in the same document
 * before the browser finished navigating away.
 */
export function consumePendingAlipayReturn(options?: {
  force?: boolean;
}): PendingAlipayMarker | null {
  const marker = peekPendingAlipayReturn();
  if (!marker) return null;

  if (
    !options?.force &&
    lastMarkedTsInCurrentDoc === marker.ts &&
    !sawHiddenSinceMark &&
    Date.now() - marker.ts < SAME_DOCUMENT_GRACE_MS
  ) {
    return null;
  }

  clearPendingAlipayReturn();
  return marker;
}

/**
 * Remove any lingering Alipay submission overlay if the browser restores the page from BFCache.
 */
export function cleanupAlipayOverlay(): void {
  const existing = document.getElementById(ALIPAY_OVERLAY_ID);
  if (existing) {
    existing.remove();
  }
}

function notifyBeforeAlipayNavigate(): void {
  try {
    window.dispatchEvent(new CustomEvent(BEFORE_ALIPAY_NAVIGATE_EVENT));
  } catch {
    // Ignore
  }
}

/**
 * Render and auto-submit Alipay POST HTML form returned by `alipaySdk.pageExec()`.
 * Also records a session marker and closes active SSE connections so hitting browser Back
 * from Alipay cashier lands reliably on Order Management -> Pending Payment Orders.
 */
export function submitAlipayPaymentHtml(paymentHtml: string, orderNo: string): void {
  cleanupAlipayOverlay();
  markPendingAlipayReturn(orderNo);
  notifyBeforeAlipayNavigate();

  const container = document.createElement('div');
  container.id = ALIPAY_OVERLAY_ID;
  container.innerHTML = paymentHtml;
  container.style.position = 'fixed';
  container.style.top = '0';
  container.style.left = '0';
  container.style.width = '100%';
  container.style.height = '100%';
  container.style.zIndex = '9999';
  container.style.background = '#F5F5F7';
  document.body.appendChild(container);
  const form = container.querySelector('form');
  if (form) {
    form.submit();
  }
}

/**
 * Unified Alipay launcher:
 * - Mobile WAP (`payChannel === 'wap'` with `paymentUrl`): navigates via top-level HTTPS GET URL
 *   so Alipay's WAP gateway immediately triggers the native Alipay App (`alipays://` / Universal Link)
 *   without causing "Confirm Form Resubmission" prompts on browser Back, while displaying a clean
 *   manual-fallback launch card in case the browser delays redirect.
 * - Desktop (`payChannel === 'page'`): submits the official POST HTML form.
 */
export function launchAlipayPayment(payload: {
  orderNo: string;
  payChannel?: AlipayPayChannel;
  paymentHtml: string;
  paymentUrl?: string;
}): void {
  if (payload.payChannel === 'wap' && isSafeHttpUrl(payload.paymentUrl)) {
    cleanupAlipayOverlay();
    markPendingAlipayReturn(payload.orderNo);
    notifyBeforeAlipayNavigate();

    const overlay = document.createElement('div');
    overlay.id = ALIPAY_OVERLAY_ID;
    overlay.className = 'kv-alipay-launch-overlay';

    const card = document.createElement('div');
    card.className = 'kv-alipay-launch-card';

    const badge = document.createElement('div');
    badge.className = 'kv-alipay-launch-badge';
    badge.textContent = 'ALIPAY 移动端快捷支付';

    const title = document.createElement('h2');
    title.className = 'kv-alipay-launch-title';
    title.textContent = '正在唤起手机支付宝 App…';

    const desc = document.createElement('p');
    desc.className = 'kv-alipay-launch-desc';
    desc.textContent = `订单 ${payload.orderNo} 已就绪。如浏览器弹窗询问是否打开“支付宝”，请点击“允许”；若未自动跳转，可点击下方按钮直接前往付款。`;

    const openLink = document.createElement('a');
    openLink.href = payload.paymentUrl;
    openLink.className = 'kv-btn kv-btn-primary kv-btn-lg';
    openLink.textContent = '立即打开支付宝 App 付款';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'kv-btn kv-btn-subtle kv-btn-lg';
    backBtn.textContent = '返回当前页面';
    backBtn.addEventListener('click', () => {
      cleanupAlipayOverlay();
      clearPendingAlipayReturn();
      try {
        window.dispatchEvent(new CustomEvent(ALIPAY_LAUNCH_CANCELLED_EVENT));
      } catch {
        // Ignore
      }
    });

    card.append(badge, title, desc, openLink, backBtn);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    window.location.assign(payload.paymentUrl);
    return;
  }

  submitAlipayPaymentHtml(payload.paymentHtml, payload.orderNo);
}
