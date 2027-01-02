import { expireOverdueOrders, reconcileActivePendingOrders } from '../services/orderService.js';
import { purgeExpiredEmailVerificationCodes } from '../services/authService.js';
import {
  tryCloseAlipayTradeOnExpire,
  tryReconcileOrderBeforeExpire,
} from '../services/alipayService.js';
import {
  retryPendingAdminOrderEmails,
  retryPendingOrderEmails,
  retryPendingStockoutEmails,
} from '../services/emailService.js';

let workerTimer: NodeJS.Timeout | null = null;
let running = false;
let lastOtpCleanupAt = 0;
const OTP_CLEANUP_INTERVAL_MS = 10 * 60_000;

export function startOrderExpiryWorker(intervalMs = 10_000): void {
  if (workerTimer) return;
  workerTimer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const confirmed = await reconcileActivePendingOrders(tryReconcileOrderBeforeExpire);
      if (confirmed > 0) {
        console.log(`[ReconcileWorker] Actively confirmed & delivered ${confirmed} paid Alipay order(s).`);
      }

      const released = await expireOverdueOrders({
        reconcileBeforeExpire: tryReconcileOrderBeforeExpire,
        closeRemoteTrade: tryCloseAlipayTradeOnExpire,
      });
      if (released > 0) {
        console.log(`[ExpiryWorker] Released ${released} expired order(s) and restored stock.`);
      }

      const retriedEmails = await retryPendingOrderEmails();
      if (retriedEmails > 0) {
        console.log(`[EmailWorker] Retried and sent ${retriedEmails} order confirmation email(s).`);
      }

      const retriedAdminOrderEmails = await retryPendingAdminOrderEmails();
      if (retriedAdminOrderEmails > 0) {
        console.log(
          `[EmailWorker] Retried and sent ${retriedAdminOrderEmails} admin order-paid notification email(s).`
        );
      }

      const retriedStockoutEmails = await retryPendingStockoutEmails();
      if (retriedStockoutEmails > 0) {
        console.log(
          `[EmailWorker] Retried and sent ${retriedStockoutEmails} product stockout restock alert email(s).`
        );
      }

      const now = Date.now();
      if (now - lastOtpCleanupAt >= OTP_CLEANUP_INTERVAL_MS) {
        lastOtpCleanupAt = now;
        const purgedCodes = await purgeExpiredEmailVerificationCodes();
        if (purgedCodes > 0) {
          console.log(`[AuthWorker] Purged ${purgedCodes} expired email verification code(s).`);
        }
      }
    } catch (err) {
      console.error('[ExpiryWorker] Sweep error:', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  }, intervalMs);
  workerTimer.unref();
}

export function stopOrderExpiryWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}
