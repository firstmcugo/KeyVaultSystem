const PENDING_ALIPAY_STORAGE_KEY = 'kv_pending_alipay_return';
const ALIPAY_OVERLAY_ID = 'kv-alipay-form-overlay';
const PENDING_MARKER_MAX_AGE_MS = 30 * 60 * 1000;

export function markPendingAlipayReturn(orderNo: string): void {
  try {
    sessionStorage.setItem(
      PENDING_ALIPAY_STORAGE_KEY,
      JSON.stringify({ orderNo, ts: Date.now() })
    );
  } catch {
    // Ignore restricted storage environments
  }
}

export function clearPendingAlipayReturn(): void {
  try {
    sessionStorage.removeItem(PENDING_ALIPAY_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function consumePendingAlipayReturn(): { orderNo: string; ts: number } | null {
  try {
    const raw = sessionStorage.getItem(PENDING_ALIPAY_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PENDING_ALIPAY_STORAGE_KEY);
    const parsed = JSON.parse(raw) as { orderNo?: string; ts?: number };
    if (
      !parsed?.orderNo ||
      typeof parsed.ts !== 'number' ||
      Date.now() - parsed.ts > PENDING_MARKER_MAX_AGE_MS
    ) {
      return null;
    }
    return { orderNo: parsed.orderNo, ts: parsed.ts };
  } catch {
    clearPendingAlipayReturn();
    return null;
  }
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

/**
 * Render and auto-submit Alipay POST HTML form returned by `alipaySdk.pageExec()`.
 * Also records a session marker so hitting browser Back from Alipay cashier lands directly
 * on Order Management -> Pending Payment Orders.
 */
export function submitAlipayPaymentHtml(paymentHtml: string, orderNo: string): void {
  cleanupAlipayOverlay();
  markPendingAlipayReturn(orderNo);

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
