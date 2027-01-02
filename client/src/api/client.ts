import type {
  AdminOrderNotificationRecordDTO,
  AdminRestockAlertSettingsDTO,
  AlipayClientHint,
  AlipayPayLaunchDTO,
  AlipayQueryResultDTO,
  AlipayRuntimeStatusDTO,
  AuthUser,
  CacheDefenseMetrics,
  CardKeyAdminDTO,
  CouponAdminDTO,
  CouponDiscountType,
  DeliveredKeyItem,
  EmailRuntimeStatusDTO,
  EmailVerificationPurpose,
  ExcelImportReport,
  OrderDTO,
  OrderEmailNotificationDTO,
  OrderPricingPreviewDTO,
  OrderRefundDTO,
  ProductDTO,
  ProductStatus,
  RestockSubscriptionAdminDTO,
  SendEmailCodeResponseDTO,
  SiteConfigDTO,
  StockoutNotificationRecordDTO,
  TierPricingRule,
} from '../../../shared/types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers ?? {}),
    },
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (!res.ok) {
    throw new ApiError(
      res.status,
      data?.error || 'REQUEST_FAILED',
      data?.message || `请求失败（HTTP ${res.status}）`,
      data?.meta
    );
  }
  return data as T;
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `idem-${crypto.randomUUID()}`;
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const api = {
  // Public Storefront
  getProducts: () =>
    request<{
      products: ProductDTO[];
      summary: { totalAvailableKeys: number; activeSkuCount: number; inStockSkuCount: number };
      serverTime: string;
    }>('/api/products'),

  getSiteConfig: () => request<{ config: SiteConfigDTO }>('/api/site-config'),

  subscribeProductRestock: (productId: number, email: string) =>
    request<{ ok: true; alreadySubscribed: boolean; message: string }>(
      `/api/products/${productId}/restock-notify`,
      {
        method: 'POST',
        body: JSON.stringify({ email }),
      }
    ),

  // Alipay Web / Mobile WAP Pay (alipay.trade.page.pay / alipay.trade.wap.pay / query / return verify)
  getAlipayStatus: () => request<AlipayRuntimeStatusDTO>('/api/alipay/status'),

  createAlipayPagePay: (body: {
    orderNo: string;
    querySecret?: string;
    clientType?: AlipayClientHint;
  }) =>
    request<AlipayPayLaunchDTO>('/api/alipay/page-pay', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  queryAlipayOrder: (body: { orderNo: string; querySecret?: string }) =>
    request<AlipayQueryResultDTO>('/api/alipay/query', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  verifyAlipayReturn: (params: Record<string, string>) =>
    request<AlipayQueryResultDTO>('/api/alipay/return/verify', {
      method: 'POST',
      body: JSON.stringify({ params }),
    }),

  // Auth
  getMe: () => request<{ user: AuthUser | null }>('/api/auth/me'),

  sendAuthEmailCode: (body: { email: string; purpose: EmailVerificationPurpose }) =>
    request<SendEmailCodeResponseDTO>('/api/auth/email-code/send', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  register: (body: {
    username: string;
    email: string;
    emailCode: string;
    password: string;
  }) =>
    request<{ user: AuthUser }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  login: (body: { username: string; password: string }) =>
    request<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  loginWithEmailCode: (body: { email: string; emailCode: string }) =>
    request<{ user: AuthUser }>('/api/auth/login/email-code', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  adminLogin: (body: { username: string; password: string }) =>
    request<{ user: AuthUser }>('/api/auth/admin/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  resetPassword: (body: { email: string; emailCode: string; newPassword: string }) =>
    request<{ user: AuthUser; message: string }>('/api/auth/password/reset', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    request<{ ok: boolean; message: string }>('/api/auth/password/change', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Orders & Auto-Delivery
  previewOrderPricing: (body: {
    productId: number;
    quantity: number;
    couponCode?: string;
  }) =>
    request<{ pricing: OrderPricingPreviewDTO }>('/api/orders/pricing-preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createOrder: (
    body: {
      productId: number;
      quantity: number;
      contactEmail: string;
      querySecret?: string;
      couponCode?: string;
      paymentChannel: 'alipay';
    },
    idempotencyKey: string
  ) =>
    request<{ order: OrderDTO; idempotentReplay: boolean }>('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(body),
    }),

  cancelOrder: (orderNo: string, querySecret?: string) =>
    request<{ order: OrderDTO; remoteClosed: boolean; message: string }>(
      `/api/orders/${encodeURIComponent(orderNo)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ querySecret }),
      }
    ),

  lookupOrder: (body: { identifier: string; querySecret?: string }) =>
    request<{ order: OrderDTO; orders: OrderDTO[] }>('/api/orders/lookup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getMyOrders: () => request<{ orders: OrderDTO[]; serverTime?: string }>('/api/orders/my'),

  // Admin APIs
  getAdminOverview: () =>
    request<{
      orders: {
        total: number;
        delivered: number;
        pending: number;
        totalRevenueCents: number;
        todayRevenueCents: number;
      };
      inventory: {
        availableKeys: number;
        lockedKeys: number;
        soldKeys: number;
        voidKeys: number;
        totalSkus: number;
        activeSkus: number;
        outOfStockSkus: number;
        lowStockSkus: number;
      };
      users: { registeredUsers: number };
      realtime: { sseClients: number };
      cacheMetrics: CacheDefenseMetrics;
    }>('/api/admin/overview'),

  getAdminOrders: (params: {
    status?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.search) qs.set('search', params.search);
    if (params.startDate) qs.set('startDate', params.startDate);
    if (params.endDate) qs.set('endDate', params.endDate);
    if (params.page !== undefined) qs.set('page', String(params.page));
    if (params.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
    return request<{
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
      items: Array<{
        id: number;
        orderNo: string;
        userId: number | null;
        buyerUsername: string;
        contactEmail: string;
        productId?: number;
        skuCode: string;
        productName: string;
        unitPriceCents: number;
        quantity: number;
        originalAmountCents: number;
        discountCents: number;
        couponCode: string | null;
        totalAmountCents: number;
        refundedAmountCents: number;
        status: string;
        paymentChannel: string;
        paymentTradeNo: string | null;
        clientIp: string | null;
        deliveredMasks: string | null;
        emailNotification: OrderEmailNotificationDTO | null;
        paidAt: string | null;
        deliveredAt: string | null;
        createdAt: string;
      }>;
    }>(`/api/admin/orders?${qs.toString()}`);
  },

  getAdminOrdersExportUrl: (params: {
    status?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.search?.trim()) qs.set('search', params.search.trim());
    if (params.startDate?.trim()) qs.set('startDate', params.startDate.trim());
    if (params.endDate?.trim()) qs.set('endDate', params.endDate.trim());
    const query = qs.toString();
    return query ? `/api/admin/orders/export?${query}` : '/api/admin/orders/export';
  },

  adminReissueOrderKeys: (
    orderNo: string,
    body: { quantity: number; reason: string; resendEmail?: boolean }
  ) =>
    request<{
      order: OrderDTO;
      reissuedKeys: DeliveredKeyItem[];
      emailNotification: OrderEmailNotificationDTO | null;
      message: string;
    }>(`/api/admin/orders/${encodeURIComponent(orderNo)}/reissue`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getAdminSiteConfig: () => request<{ config: SiteConfigDTO }>('/api/admin/site-config'),

  updateAdminSiteConfig: (
    body: Partial<Omit<SiteConfigDTO, 'updatedBy' | 'updatedAt'>>
  ) =>
    request<{ config: SiteConfigDTO; message: string }>('/api/admin/site-config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  getAdminCoupons: () => request<{ coupons: CouponAdminDTO[] }>('/api/admin/coupons'),

  createAdminCoupon: (body: {
    code: string;
    name: string;
    discountType: CouponDiscountType;
    discountValue: number;
    minOrderCents?: number;
    maxUses?: number;
    productId?: number | null;
    status?: 'active' | 'inactive';
    expiresAt?: string | null;
  }) =>
    request<{ coupon: CouponAdminDTO }>('/api/admin/coupons', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  toggleAdminCouponStatus: (id: number, status: 'active' | 'inactive') =>
    request<{ coupon: CouponAdminDTO }>(`/api/admin/coupons/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  deleteAdminCoupon: (id: number) =>
    request<{ deletedCode: string }>(`/api/admin/coupons/${id}`, {
      method: 'DELETE',
    }),

  getAdminRestockSubscriptions: () =>
    request<{ subscriptions: RestockSubscriptionAdminDTO[] }>('/api/admin/restock-subscriptions'),

  getAdminEmailStatus: () => request<EmailRuntimeStatusDTO>('/api/admin/email/status'),

  getAdminRestockEmailSettings: () =>
    request<{
      settings: AdminRestockAlertSettingsDTO;
      recentAlerts: StockoutNotificationRecordDTO[];
      recentOrderAlerts: AdminOrderNotificationRecordDTO[];
    }>('/api/admin/email/restock-settings'),

  updateAdminRestockEmailSettings: (recipientEmail: string) =>
    request<{
      settings: AdminRestockAlertSettingsDTO;
      recentAlerts: StockoutNotificationRecordDTO[];
      recentOrderAlerts: AdminOrderNotificationRecordDTO[];
      message: string;
    }>('/api/admin/email/restock-settings', {
      method: 'PUT',
      body: JSON.stringify({ recipientEmail }),
    }),

  sendAdminRestockTestEmail: (recipientEmail?: string) =>
    request<{ recipientEmail: string; messageId: string | null; message: string }>(
      '/api/admin/email/restock-test',
      {
        method: 'POST',
        body: JSON.stringify(recipientEmail ? { recipientEmail } : {}),
      }
    ),

  sendAdminTestEmail: (recipientEmail: string) =>
    request<{ recipientEmail: string; messageId: string | null; message: string }>(
      '/api/admin/email/test',
      {
        method: 'POST',
        body: JSON.stringify({ recipientEmail }),
      }
    ),

  adminResendOrderEmail: (orderNo: string) =>
    request<{
      sent: boolean;
      skippedReplay?: boolean;
      notification: OrderEmailNotificationDTO;
      message: string;
    }>(`/api/admin/orders/${encodeURIComponent(orderNo)}/resend-email`, {
      method: 'POST',
    }),

  adminQueryAlipayOrder: (orderNo: string) =>
    request<AlipayQueryResultDTO>(`/api/admin/orders/${encodeURIComponent(orderNo)}/query`, {
      method: 'POST',
    }),

  adminCloseAlipayOrder: (orderNo: string) =>
    request<{ order: OrderDTO; remoteClosed: boolean; message: string }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/close`,
      { method: 'POST' }
    ),

  adminGetOrderRefunds: (orderNo: string) =>
    request<{ refunds: OrderRefundDTO[] }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/refunds`
    ),

  adminRefundAlipayOrder: (
    orderNo: string,
    body: { refundAmountCents: number; refundReason: string; outRequestNo?: string }
  ) =>
    request<{ refund: OrderRefundDTO; order: OrderDTO; message: string }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/refund`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  adminQueryAlipayRefund: (orderNo: string, outRequestNo: string) =>
    request<{ refund: OrderRefundDTO; order: OrderDTO; message: string }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/refund-query`,
      {
        method: 'POST',
        body: JSON.stringify({ outRequestNo }),
      }
    ),

  getAdminUsers: () =>
    request<{
      users: Array<{
        id: number;
        username: string;
        email: string | null;
        role: string;
        status: string;
        orderCount: number;
        totalSpentCents: number;
        lastLoginAt: string | null;
        createdAt: string;
      }>;
    }>('/api/admin/users'),

  getAdminProducts: (params?: {
    search?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.status) qs.set('status', params.status);
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{
      products: Array<ProductDTO & { lockedCount: number; voidCount: number }>;
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
    }>(`/api/admin/products${suffix}`);
  },

  createAdminProduct: (body: {
    skuCode: string;
    name: string;
    category: string;
    description: string;
    deliveryNote: string;
    priceCents: number;
    maxPerOrder: number;
    status: ProductStatus;
    productType?: 'card_key' | 'account';
    tierPricing?: TierPricingRule[];
    initialStockCount?: number;
    initialKeys?: string[];
  }) =>
    request<{ product: ProductDTO & { generatedKeyCount: number; batchNo: string | null } }>(
      '/api/admin/products',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  updateAdminProduct: (
    id: number,
    body: Partial<{
      skuCode: string;
      name: string;
      category: string;
      description: string;
      deliveryNote: string;
      priceCents: number;
      maxPerOrder: number;
      status: ProductStatus;
      productType: 'card_key' | 'account';
      tierPricing: TierPricingRule[];
      appendKeys: string[];
    }>
  ) =>
    request<{
      product: ProductDTO;
      stockAdjustment?: {
        previousStockCount: number;
        newStockCount: number;
        addedCount: number;
        batchNo: string | null;
      };
    }>(`/api/admin/products/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  batchConfigureProducts: (body: {
    productIds: number[];
    status?: ProductStatus;
    category?: string;
    priceCents?: number;
    maxPerOrder?: number;
  }) =>
    request<{ updatedCount: number }>('/api/admin/products/batch', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteAdminProduct: (id: number) =>
    request<{
      deletedCount: number;
      deletedProducts: Array<{
        id: number;
        skuCode: string;
        name: string;
        removedKeysCount: number;
      }>;
      removedKeysCount: number;
      skippedProtected: Array<{
        id: number;
        skuCode: string;
        name: string;
        orderCount: number;
        lockedKeyCount: number;
        soldKeyCount: number;
        reason: string;
      }>;
    }>(`/api/admin/products/${id}`, {
      method: 'DELETE',
    }),

  batchDeleteAdminProducts: (productIds: number[]) =>
    request<{
      deletedCount: number;
      deletedProducts: Array<{
        id: number;
        skuCode: string;
        name: string;
        removedKeysCount: number;
      }>;
      removedKeysCount: number;
      skippedProtected: Array<{
        id: number;
        skuCode: string;
        name: string;
        orderCount: number;
        lockedKeyCount: number;
        soldKeyCount: number;
        reason: string;
      }>;
    }>('/api/admin/products/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ productIds }),
    }),

  getAdminKeys: (params: {
    productId?: number;
    skuSearch?: string;
    status?: string;
    batchNo?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.productId) qs.set('productId', String(params.productId));
    if (params.skuSearch) qs.set('skuSearch', params.skuSearch);
    if (params.status) qs.set('status', params.status);
    if (params.batchNo) qs.set('batchNo', params.batchNo);
    if (params.page !== undefined) qs.set('page', String(params.page));
    if (params.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
    return request<{
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
      items: CardKeyAdminDTO[];
    }>(`/api/admin/keys?${qs.toString()}`);
  },

  revealAdminKey: (id: number) =>
    request<{ id: number; keyCode: string; keyMask: string }>(`/api/admin/keys/${id}/reveal`, {
      method: 'POST',
    }),

  voidAdminKeys: (cardKeyIds: number[]) =>
    request<{ voidedCount: number; skippedProtectedCount: number }>('/api/admin/keys/void', {
      method: 'POST',
      body: JSON.stringify({ cardKeyIds }),
    }),

  importExcel: (formData: FormData) =>
    request<{ report: ExcelImportReport }>('/api/admin/excel/import', {
      method: 'POST',
      body: formData,
    }),

  getImportBatches: () =>
    request<{
      batches: Array<{
        id: number;
        batchNo: string;
        adminUsername: string;
        filename: string;
        mode: string;
        targetSkuCode: string | null;
        totalRows: number;
        insertedRows: number;
        duplicateRows: number;
        invalidRows: number;
        createdAt: string;
      }>;
    }>('/api/admin/batches'),

  getAuditLogs: () =>
    request<{
      logs: Array<{
        id: number;
        actorUsername: string;
        actorRole: string;
        action: string;
        targetType: string;
        targetId: string;
        detail: unknown;
        ipAddress: string | null;
        createdAt: string;
      }>;
    }>('/api/admin/audit-logs'),

  runCacheDrill: () =>
    request<{
      drill: {
        penetrationBlockedDelta: number;
        singleFlightCoalescedDelta: number;
        dbQueriesSavedDelta: number;
      };
      metrics: CacheDefenseMetrics;
    }>('/api/admin/cache/drill', { method: 'POST' }),

  rebuildBloomFilter: () =>
    request<{ ok: boolean; warmed: { products: number; orders: number }; metrics: CacheDefenseMetrics }>(
      '/api/admin/cache/rebuild-bloom',
      { method: 'POST' }
    ),
};
