export type UserRole = 'user' | 'admin';
export type EmailVerificationPurpose = 'register' | 'login' | 'reset_password';
export type ProductStatus = 'active' | 'inactive';
export type ProductType = 'card_key' | 'account';
export type CouponDiscountType = 'fixed' | 'percent';

export interface TierPricingRule {
  minQty: number;
  /** Discount percentage to pay, e.g. 95 means 95折 (5% off), 90 means 9折 (10% off) */
  discountPercent: number;
}

export interface SiteConfigDTO {
  siteNoticeEnabled: boolean;
  siteNoticeTitle: string;
  siteNoticeItems: string[];
  supportLabel: string;
  supportUrl: string;
  cardKeyUsageUrl: string;
  sheerIdVideoUrl: string;
  allowGuestCheckout: boolean;
  maxPendingOrdersPerUser: number;
  maxPendingOrdersPerIp: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface CouponAdminDTO {
  id: number;
  code: string;
  name: string;
  discountType: CouponDiscountType;
  /** Fixed amount in cents when discountType='fixed'; percentage paid (1-99) when discountType='percent' */
  discountValue: number;
  minOrderCents: number;
  maxUses: number;
  usedCount: number;
  productId: number | null;
  productSkuCode: string | null;
  productName: string | null;
  status: 'active' | 'inactive';
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderPricingPreviewDTO {
  unitPriceCents: number;
  quantity: number;
  originalAmountCents: number;
  appliedTierRule: TierPricingRule | null;
  tierDiscountCents: number;
  couponCode: string | null;
  couponName: string | null;
  couponDiscountCents: number;
  totalDiscountCents: number;
  finalAmountCents: number;
}

export interface RestockSubscriptionAdminDTO {
  id: number;
  productId: number;
  skuCode: string;
  productName: string;
  email: string;
  status: 'pending' | 'notified';
  notifiedAt: string | null;
  createdAt: string;
}
export type CardKeyStatus = 'available' | 'locked' | 'sold' | 'void';
export type OrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'delivered'
  | 'expired'
  | 'cancelled'
  | 'refunded';

export type AlipayTradeBusinessState = 'PAID' | 'PENDING_PAYMENT' | 'CLOSED' | 'UNKNOWN';
export type AlipayPayChannel = 'page' | 'wap';
export type AlipayClientHint = 'auto' | 'pc' | 'mobile';
export type EmailNotificationStatus = 'pending' | 'sent' | 'failed' | 'skipped_unconfigured';

export interface OrderEmailNotificationDTO {
  status: EmailNotificationStatus;
  recipientEmail: string;
  attemptCount: number;
  sentAt: string | null;
  lastError: string | null;
}

export interface EmailRuntimeStatusDTO {
  configured: boolean;
  host: string | null;
  port: number;
  secure: boolean;
  fromEmail: string | null;
  fromName: string;
  missingMessage?: string;
}

export interface AdminRestockAlertSettingsDTO {
  recipientEmail: string;
  enabled: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface StockoutNotificationRecordDTO {
  id: number;
  productId: number;
  skuCode: string;
  productName: string;
  triggerReason: string;
  triggerOrderNo: string | null;
  recipientEmail: string;
  status: EmailNotificationStatus;
  activeCycle: boolean;
  attemptCount: number;
  sentAt: string | null;
  resolvedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface AdminOrderNotificationRecordDTO {
  id: number;
  orderId: number;
  orderNo: string;
  eventType: 'order_delivered' | 'order_paid_pending_fulfillment';
  skuCode: string;
  productName: string;
  quantity: number;
  totalAmountCents: number;
  buyerEmail: string;
  recipientEmail: string;
  status: EmailNotificationStatus;
  attemptCount: number;
  sentAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface AuthUser {
  id: number;
  username: string;
  email: string | null;
  role: UserRole;
}

export interface SendEmailCodeResponseDTO {
  ok: true;
  email: string;
  purpose: EmailVerificationPurpose;
  expiresInSeconds: number;
  cooldownSeconds: number;
  message: string;
}

export interface ProductDTO {
  id: number;
  skuCode: string;
  name: string;
  category: string;
  description: string;
  deliveryNote: string;
  priceCents: number;
  currency: string;
  stockCount: number;
  soldCount: number;
  maxPerOrder: number;
  status: ProductStatus;
  productType: ProductType;
  tierPricing?: TierPricingRule[];
  updatedAt: string;
}

export interface DeliveredKeyItem {
  cardKeyId: number;
  keyCode: string;
  keyMask: string;
  remark: string;
  deliveredAt: string;
}

export interface OrderRefundDTO {
  id: number;
  orderNo: string;
  outRequestNo: string;
  tradeNo: string | null;
  refundAmountCents: number;
  refundReason: string;
  status: 'pending' | 'success' | 'failed';
  fundChange: string | null;
  alipayRefundStatus: string | null;
  operatorUsername: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrderDTO {
  id: number;
  orderNo: string;
  userId: number | null;
  buyerUsername: string | null;
  contactEmail: string;
  productId: number;
  skuCode: string;
  productName: string;
  productType: ProductType;
  unitPriceCents: number;
  quantity: number;
  originalAmountCents?: number;
  discountCents?: number;
  couponCode?: string | null;
  totalAmountCents: number;
  refundedAmountCents: number;
  status: OrderStatus;
  paymentChannel: string;
  paymentTradeNo: string | null;
  expiresAt: string;
  paidAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  deliveredKeys?: DeliveredKeyItem[];
  refunds?: OrderRefundDTO[];
  emailNotification?: OrderEmailNotificationDTO | null;
}

export interface AlipayRuntimeStatusDTO {
  configured: boolean;
  mode: 'sandbox' | 'production';
  source: 'sandbox_json' | 'env' | 'unconfigured';
  returnUrl: string;
  hasNotifyUrl: boolean;
  mobileWapEnabled: boolean;
  missingMessage?: string;
}

export interface AlipayPayLaunchDTO {
  orderNo: string;
  payChannel: AlipayPayChannel;
  paymentHtml: string;
  paymentUrl?: string;
  returnUrl: string;
  quitUrl?: string;
  mode: 'sandbox' | 'production';
}

export interface AlipayQueryResultDTO {
  orderNo: string;
  businessState: AlipayTradeBusinessState;
  alipayTradeStatus: string | null;
  alipayTradeNo: string | null;
  order: OrderDTO;
  message: string;
}

export interface CardKeyAdminDTO {
  id: number;
  productId: number;
  skuCode: string;
  productName: string;
  batchNo: string;
  keyMask: string;
  remark: string;
  status: CardKeyStatus;
  orderId: number | null;
  orderNo: string | null;
  lockedUntil: string | null;
  soldAt: string | null;
  createdAt: string;
}

export interface ExcelRowIssue {
  rowNumber: number;
  reason: string;
  rawPreview: string;
}

export interface ExcelImportReport {
  dryRun: boolean;
  batchNo: string | null;
  mode: 'single_sku' | 'multi_sku_upsert';
  totalRows: number;
  validRows: number;
  insertedRows: number;
  duplicateInFile: number;
  duplicateInDb: number;
  invalidRows: number;
  affectedSkus: Array<{
    skuCode: string;
    productName: string;
    addedCount: number;
    newStockCount: number;
  }>;
  issues: ExcelRowIssue[];
}

export interface CacheDefenseMetrics {
  mode: 'redis' | 'local';
  bloomFilterSizeBits: number;
  bloomFilterItems: number;
  cacheHits: number;
  cacheMisses: number;
  bloomRejectedPenetrations: number;
  nullCacheBlockedPenetrations: number;
  singleFlightCoalescedBreakdown: number;
  logicalExpireBackgroundRefreshes: number;
  rateLimitedRequests: number;
  dbQueriesSaved: number;
}

export interface StockUpdateEvent {
  type: 'stock_snapshot' | 'stock_delta';
  timestamp: string;
  reason?: string;
  products: Array<{
    id: number;
    skuCode: string;
    stockCount: number;
    soldCount: number;
    status: ProductStatus;
  }>;
}
