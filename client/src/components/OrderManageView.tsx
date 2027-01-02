import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AlipayPayLaunchDTO, AuthUser, OrderDTO } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { useSiteConfig } from '../context/SiteConfigContext';
import {
  downloadTextFile,
  emailNotificationStatusLabel,
  formatTime,
  formatYuan,
  orderStatusLabel,
  productTypeUnit,
} from '../utils/format';
import {
  detectAlipayClientType,
  isMobileBrowser,
  isWeChatBrowser,
  launchAlipayPayment,
} from '../utils/alipayLauncher';
import {
  CARD_KEY_USAGE_URL,
  CardKeyUsageBox,
  isOrderPurchaseCompleted,
} from './CardKeyUsageBox';
import { SheerIdGuideButton } from './SheerIdVideoModal';
import { WeChatPayGuideModal } from './WeChatPayGuideModal';

export type OrderManageSubTab = 'completed' | 'pending';

interface OrderManageViewProps {
  user: AuthUser | null;
  subTab: OrderManageSubTab;
  onSubTabChange: (next: OrderManageSubTab) => void;
  onOpenAuth: () => void;
  onGoStore: () => void;
  onRefreshCatalog: () => void;
}

function formatCountdownMMSS(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function OrderManageView({
  user,
  subTab,
  onSubTabChange,
  onOpenAuth,
  onGoStore,
  onRefreshCatalog,
}: OrderManageViewProps) {
  const { config: siteConfig } = useSiteConfig();
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'error' | 'warn'; text: string } | null>(
    null
  );
  const [busyOrderNo, setBusyOrderNo] = useState<string | null>(null);
  const [orderNoticeMap, setOrderNoticeMap] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [wechatGuide, setWechatGuide] = useState<{
    payRes: AlipayPayLaunchDTO;
    amountCents: number;
  } | null>(null);

  const isMobile = isMobileBrowser();
  const isWeChat = isWeChatBrowser();

  // Live 1-second clock aligned with backend serverTime to prevent local clock drift
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const expiredTriggeredRef = useRef<Set<string>>(new Set());
  const lastAutoSyncAtRef = useRef(0);

  const loadMyOrders = useCallback(
    async (silent = false) => {
      if (!user) {
        setOrders([]);
        return;
      }
      if (!silent) setLoading(true);
      try {
        const res = await api.getMyOrders();
        setOrders(res.orders);
        if (res.serverTime) {
          const serverMs = new Date(res.serverTime).getTime();
          if (!Number.isNaN(serverMs)) {
            setClockOffsetMs(serverMs - Date.now());
          }
        }
      } catch (err) {
        if (!silent) {
          setBanner({
            type: 'error',
            text: err instanceof ApiError ? err.message : '加载订单列表失败，请稍后重试',
          });
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void loadMyOrders();
  }, [loadMyOrders]);

  // Refresh orders & stock immediately when returning from Alipay cashier via browser Back / BFCache
  useEffect(() => {
    const onPageShow = () => {
      void loadMyOrders(true);
      onRefreshCatalog();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [loadMyOrders, onRefreshCatalog]);

  // 1-second ticker for real-time pending-order cancellation countdown
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now() + clockOffsetMs);
    }, 1000);
    setNowMs(Date.now() + clockOffsetMs);
    return () => clearInterval(timer);
  }, [clockOffsetMs]);

  const completedOrders = useMemo(
    () => orders.filter((o) => o.status === 'delivered' || o.status === 'refunded'),
    [orders]
  );

  const pendingOrders = useMemo(
    () => orders.filter((o) => o.status === 'pending_payment'),
    [orders]
  );

  // Silently sync active pending orders when buyer switches back from the mobile Alipay App
  useEffect(() => {
    if (!user || pendingOrders.length === 0) return;

    const syncPendingOnVisible = async () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastAutoSyncAtRef.current < 4000) return;
      lastAutoSyncAtRef.current = now;

      let paidOrderNo: string | null = null;
      let anyClosed = false;
      for (const ord of pendingOrders.slice(0, 3)) {
        try {
          const res = await api.queryAlipayOrder({ orderNo: ord.orderNo });
          if (res.businessState === 'PAID') {
            paidOrderNo = ord.orderNo;
            break;
          }
          if (res.businessState === 'CLOSED') {
            anyClosed = true;
          }
        } catch {
          // Ignore transient query errors during background sync
        }
      }

      if (paidOrderNo) {
        await loadMyOrders(true);
        onRefreshCatalog();
        setWechatGuide(null);
        setBanner({ type: 'ok', text: `[${paidOrderNo}] 已自动核验支付宝付款成功并完成发卡` });
        onSubTabChange('completed');
      } else if (anyClosed) {
        await loadMyOrders(true);
        onRefreshCatalog();
      }
    };

    const onVisibility = () => {
      void syncPendingOnVisible();
    };
    const onPageShow = () => {
      void syncPendingOnVisible();
    };

    if (subTab === 'pending') {
      void syncPendingOnVisible();
    }

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [user, subTab, pendingOrders, loadMyOrders, onRefreshCatalog, onSubTabChange]);

  // When a pending order's 5-min countdown hits 00:00, auto-refresh once backend sweeper rolls it back
  useEffect(() => {
    if (!user || pendingOrders.length === 0) return;
    let newlyExpired = false;
    for (const ord of pendingOrders) {
      const remainMs = new Date(ord.expiresAt).getTime() - nowMs;
      if (remainMs <= 0 && !expiredTriggeredRef.current.has(ord.orderNo)) {
        expiredTriggeredRef.current.add(ord.orderNo);
        newlyExpired = true;
      }
    }
    if (!newlyExpired) return;
    const t1 = setTimeout(() => {
      void loadMyOrders(true);
      onRefreshCatalog();
    }, 2500);
    const t2 = setTimeout(() => {
      void loadMyOrders(true);
      onRefreshCatalog();
    }, 6500);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [user, pendingOrders, nowMs, loadMyOrders, onRefreshCatalog]);

  const handleContinuePay = async (ord: OrderDTO) => {
    if (busyOrderNo) return;
    setBanner(null);
    setBusyOrderNo(ord.orderNo);
    try {
      const payRes = await api.createAlipayPagePay({
        orderNo: ord.orderNo,
        clientType: detectAlipayClientType(),
      });
      if (isWeChat) {
        setWechatGuide({ payRes, amountCents: ord.totalAmountCents });
        setBanner({
          type: 'warn',
          text: `订单 ${ord.orderNo} 处于微信内置浏览器环境，请点击右上角「在默认浏览器中打开」后拉起支付宝 App 付款。`,
        });
        return;
      }
      setBanner({
        type: 'ok',
        text:
          payRes.payChannel === 'wap'
            ? `正在为订单 ${ord.orderNo} 唤起手机支付宝 App，请在倒计时结束前完成支付...`
            : `正在为订单 ${ord.orderNo} 跳转至支付宝收银台，请在倒计时结束前完成支付...`,
      });
      launchAlipayPayment(payRes);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof ApiError ? err.message : '拉起支付宝收银台失败，请稍后重试',
      });
      void loadMyOrders(true);
      onRefreshCatalog();
    } finally {
      setBusyOrderNo(null);
    }
  };

  const handleSyncPayStatus = async (orderNo: string) => {
    if (busyOrderNo) return;
    setBanner(null);
    setOrderNoticeMap((prev) => {
      const next = { ...prev };
      delete next[orderNo];
      return next;
    });
    setBusyOrderNo(orderNo);
    try {
      const res = await api.queryAlipayOrder({ orderNo });
      await loadMyOrders(true);
      onRefreshCatalog();
      if (res.businessState === 'PAID') {
        setBanner({ type: 'ok', text: `[${orderNo}] ${res.message}` });
        onSubTabChange('completed');
      } else {
        setOrderNoticeMap((prev) => ({ ...prev, [orderNo]: '交易不存在' }));
        setBanner({ type: 'error', text: `[${orderNo}] 交易不存在` });
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '查询支付宝状态失败';
      setOrderNoticeMap((prev) => ({ ...prev, [orderNo]: msg }));
      setBanner({
        type: 'error',
        text: `[${orderNo}] ${msg}`,
      });
    } finally {
      setBusyOrderNo(null);
    }
  };

  const handleCancelPending = async (orderNo: string) => {
    if (busyOrderNo) return;
    setBanner(null);
    setBusyOrderNo(orderNo);
    try {
      const res = await api.cancelOrder(orderNo);
      setBanner({ type: 'ok', text: `[${orderNo}] ${res.message}` });
      await loadMyOrders(true);
      onRefreshCatalog();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof ApiError ? err.message : '取消订单失败',
      });
    } finally {
      setBusyOrderNo(null);
    }
  };

  const copyText = async (text: string, marker: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(marker);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      setBanner({ type: 'error', text: '浏览器剪贴板受限，请手动选中复制或导出 TXT' });
    }
  };

  const exportOrderKeys = (ord: OrderDTO) => {
    if (!ord.deliveredKeys?.length) return;
    const isAcc = ord.productType === 'account';
    const lines = [
      `淘淘快递员 ${isAcc ? '成品号自动发货凭证' : '自动发卡凭证'}`,
      `订单号: ${ord.orderNo}`,
      `支付宝交易号: ${ord.paymentTradeNo ?? ''}`,
      `商品: ${ord.productName} (${ord.skuCode})`,
      `数量: ${ord.quantity} ${productTypeUnit(ord.productType)} | 实付: ${formatYuan(ord.totalAmountCents)}`,
      `发货时间: ${formatTime(ord.deliveredAt)}`,
      ...(!isAcc ? [`卡密使用地址: ${siteConfig.cardKeyUsageUrl || CARD_KEY_USAGE_URL}`] : []),
      `----------------------------------------`,
      ...ord.deliveredKeys.map((k, i) => `${i + 1}. ${k.keyCode}`),
    ];
    downloadTextFile(`${ord.orderNo}-${isAcc ? 'accounts' : 'keys'}.txt`, lines.join('\n'));
  };

  if (!user) {
    return (
      <div className="kv-page-flex" style={{ justifyContent: 'center', alignItems: 'center' }}>
        <section className="kv-panel" style={{ width: '100%', maxWidth: 520 }}>
          <div className="kv-panel-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="kv-led kv-led-accent" aria-hidden="true" />
              <span className="kv-panel-title">订单管理</span>
            </div>
          </div>
          <div
            className="kv-panel-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
          >
            <p style={{ fontSize: 14, color: 'var(--kv-ink-secondary)', lineHeight: 1.6 }}>
              请先使用账号密码登录，即可查看您的 <strong>已完成订单</strong>（随时复制与导出已发卡密）及{' '}
              <strong>待支付订单</strong>（实时显示 5 分钟取消倒计时、一键继续支付宝付款或取消释放库存）。
            </p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="kv-btn kv-btn-primary" onClick={onOpenAuth}>
                登录账号密码
              </button>
              <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoStore}>
                返回发卡柜台
              </button>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="kv-page-flex">
      <div
        className="kv-pin"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em' }}>订单管理</h1>
        <button
          type="button"
          className="kv-btn kv-btn-subtle kv-btn-sm"
          disabled={loading}
          onClick={() => {
            void loadMyOrders();
            onRefreshCatalog();
          }}
        >
          {loading ? '刷新中...' : '刷新订单'}
        </button>
      </div>

      {/* Secondary Menu: Completed Orders / Pending Payment Orders */}
      <div className="kv-segment-bar is-two-col" role="tablist" aria-label="订单管理二级菜单">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'completed'}
          className={`kv-segment-btn ${subTab === 'completed' ? 'is-active' : ''}`}
          onClick={() => onSubTabChange('completed')}
        >
          <span>已完成订单</span>
          <span className="kv-segment-badge">{completedOrders.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'pending'}
          className={`kv-segment-btn ${subTab === 'pending' ? 'is-active' : ''}`}
          onClick={() => onSubTabChange('pending')}
        >
          {pendingOrders.length > 0 && <span className="kv-led kv-led-warn" aria-hidden="true" />}
          <span>待支付订单</span>
          <span className="kv-segment-badge">{pendingOrders.length}</span>
        </button>
      </div>

      {banner && (
        <div
          className={`kv-pin kv-alert ${
            banner.type === 'ok'
              ? 'kv-alert-ok'
              : banner.type === 'warn'
                ? 'kv-alert-warn'
                : 'kv-alert-error'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* SUB-TAB: PENDING PAYMENT ORDERS WITH REAL-TIME COUNTDOWN */}
      {subTab === 'pending' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">待支付订单（共 {pendingOrders.length} 笔）</span>
          </div>

          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            {loading && pendingOrders.length === 0 ? (
              <p style={{ color: 'var(--kv-ink-muted)', fontSize: 13.5 }}>正在加载待支付订单...</p>
            ) : pendingOrders.length === 0 ? (
              <div
                style={{
                  padding: '20px 0',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 12,
                }}
              >
                <span style={{ color: 'var(--kv-ink-secondary)', fontSize: 14 }}>
                  当前没有待支付订单。已超时或取消的订单会自动释放库存。
                </span>
                <button type="button" className="kv-btn kv-btn-primary kv-btn-sm" onClick={onGoStore}>
                  前往发卡柜台选购
                </button>
              </div>
            ) : (
              pendingOrders.map((ord) => {
                const remainSec = Math.max(
                  0,
                  Math.ceil((new Date(ord.expiresAt).getTime() - nowMs) / 1000)
                );
                const isUrgent = remainSec > 0 && remainSec <= 60;
                const isExpiredNow = remainSec <= 0;
                const isBusy = busyOrderNo === ord.orderNo;

                return (
                  <article
                    key={ord.id}
                    style={{
                      border: '1px solid var(--kv-border-subtle)',
                      borderRadius: 'var(--kv-radius-card)',
                      padding: '16px 18px',
                      background: 'var(--kv-surface-hover)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <span className="mono" style={{ fontSize: 14.5, fontWeight: 600 }}>
                          {ord.orderNo}
                        </span>
                        <span className="kv-status-tag is-warn">
                          <span className="kv-led kv-led-warn" aria-hidden="true" />
                          <span>待支付（已锁库）</span>
                        </span>
                      </div>

                      {/* Real-Time Cancellation Countdown */}
                      <div
                        className={`kv-status-tag ${isExpiredNow || isUrgent ? 'is-off' : 'is-warn'}`}
                        style={{ padding: '5px 12px', fontSize: 13 }}
                        aria-live="polite"
                      >
                        <span
                          className={`kv-led ${isExpiredNow || isUrgent ? 'kv-led-off' : 'kv-led-warn'}`}
                          aria-hidden="true"
                        />
                        {isExpiredNow ? (
                          <span>超时已到，正在自动取消并回滚库存...</span>
                        ) : (
                          <span>
                            订单取消倒计时：
                            <strong className="mono" style={{ fontSize: 14, marginLeft: 4 }}>
                              {formatCountdownMMSS(remainSec)}
                            </strong>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="kv-order-meta-grid">
                      <div>
                        <div className="kv-label">商品规格</div>
                        <div style={{ fontSize: 14, fontWeight: 500, marginTop: 2 }}>
                          {ord.productName}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                          {ord.skuCode}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">购买数量 / 应付总额</div>
                        <div className="mono" style={{ fontSize: 15, fontWeight: 600, marginTop: 2 }}>
                          {ord.quantity} 张 · {formatYuan(ord.totalAmountCents)}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">接收邮箱</div>
                        <div
                          className="mono"
                          style={{ fontSize: 12.5, marginTop: 4, overflowWrap: 'anywhere' }}
                        >
                          {ord.contactEmail}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">下单时间 / 截止时间</div>
                        <div
                          className="mono"
                          style={{ fontSize: 12, color: 'var(--kv-ink-secondary)', marginTop: 3 }}
                        >
                          {formatTime(ord.createdAt)}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                          截止: {formatTime(ord.expiresAt)}
                        </div>
                      </div>
                    </div>

                    {orderNoticeMap[ord.orderNo] && (
                      <div className="kv-alert kv-alert-error" role="alert">
                        {orderNoticeMap[ord.orderNo]}
                      </div>
                    )}

                    <div className="kv-order-actions">
                      <button
                        type="button"
                        className="kv-btn kv-btn-primary kv-btn-sm"
                        disabled={isBusy || isExpiredNow}
                        onClick={() => void handleContinuePay(ord)}
                      >
                        {isBusy
                          ? '处理中...'
                          : isMobile
                            ? '拉起支付宝 App 付款'
                            : '继续前往支付宝付款'}
                      </button>
                      <button
                        type="button"
                        className="kv-btn kv-btn-subtle kv-btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleSyncPayStatus(ord.orderNo)}
                      >
                        我已完成付款·核验发卡
                      </button>
                      <button
                        type="button"
                        className="kv-btn kv-btn-danger kv-btn-sm"
                        disabled={isBusy || isExpiredNow}
                        onClick={() => void handleCancelPending(ord.orderNo)}
                      >
                        取消订单并释放库存
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>
      )}

      {/* SUB-TAB: COMPLETED ORDERS */}
      {subTab === 'completed' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">已完成订单（共 {completedOrders.length} 笔）</span>
          </div>

          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            {loading && completedOrders.length === 0 ? (
              <p style={{ color: 'var(--kv-ink-muted)', fontSize: 13.5 }}>正在加载已完成订单...</p>
            ) : completedOrders.length === 0 ? (
              <div
                style={{
                  padding: '20px 0',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 12,
                }}
              >
                <span style={{ color: 'var(--kv-ink-secondary)', fontSize: 14 }}>
                  您还没有已完成的订单。付款成功后自动发放的卡密会永久保存在这里。
                </span>
                <button type="button" className="kv-btn kv-btn-primary kv-btn-sm" onClick={onGoStore}>
                  前往发卡柜台选购
                </button>
              </div>
            ) : (
              completedOrders.map((ord) => {
                const st = orderStatusLabel(ord.status);
                const em = ord.emailNotification
                  ? emailNotificationStatusLabel(ord.emailNotification.status)
                  : null;
                return (
                  <article
                    key={ord.id}
                    style={{
                      border: '1px solid var(--kv-border-subtle)',
                      borderRadius: 'var(--kv-radius-card)',
                      padding: '16px 18px',
                      background: 'var(--kv-surface-hover)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <span className="mono" style={{ fontSize: 14.5, fontWeight: 600 }}>
                          {ord.orderNo}
                        </span>
                        <span className={`kv-status-tag ${st.tone !== 'neutral' ? `is-${st.tone}` : ''}`}>
                          <span
                            className={`kv-led kv-led-${st.tone === 'neutral' ? 'accent' : st.tone}`}
                            aria-hidden="true"
                          />
                          <span>{st.text}</span>
                        </span>
                        {em && (
                          <span className={`kv-status-tag ${em.tone !== 'neutral' ? `is-${em.tone}` : ''}`}>
                            <span
                              className={`kv-led kv-led-${em.tone === 'neutral' ? 'accent' : em.tone}`}
                              aria-hidden="true"
                            />
                            <span>{em.text}</span>
                          </span>
                        )}
                      </div>
                      <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                        发货时间：{formatTime(ord.deliveredAt || ord.createdAt)}
                      </span>
                    </div>

                    <div className="kv-order-meta-grid">
                      <div>
                        <div className="kv-label">商品规格</div>
                        <div style={{ fontSize: 14, fontWeight: 500, marginTop: 2 }}>
                          {ord.productName}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                          {ord.skuCode}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">数量 / 实付金额</div>
                        <div className="mono" style={{ fontSize: 15, fontWeight: 600, marginTop: 2 }}>
                          {ord.quantity} {productTypeUnit(ord.productType)} ·{' '}
                          {formatYuan(ord.totalAmountCents)}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">支付宝交易号</div>
                        <div className="mono" style={{ fontSize: 12, marginTop: 4, wordBreak: 'break-all' }}>
                          {ord.paymentTradeNo || '—'}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">接收邮箱</div>
                        <div
                          className="mono"
                          style={{ fontSize: 12.5, marginTop: 4, overflowWrap: 'anywhere' }}
                        >
                          {ord.contactEmail}
                        </div>
                      </div>
                    </div>

                    {isOrderPurchaseCompleted(ord) &&
                      (ord.productType === 'card_key' ? (
                        <CardKeyUsageBox />
                      ) : (
                        <SheerIdGuideButton variant="card" />
                      ))}

                    {ord.deliveredKeys && ord.deliveredKeys.length > 0 && (
                      <div>
                        <div className="kv-key-header">
                          <span className="kv-label">
                            {ord.productType === 'account'
                              ? `已发放成品号账号密码（共 ${ord.deliveredKeys.length} 个）`
                              : `已发放卡密明文（共 ${ord.deliveredKeys.length} 张）`}
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() =>
                                void copyText(
                                  ord.deliveredKeys!.map((k) => k.keyCode).join('\n'),
                                  `all-${ord.id}`
                                )
                              }
                            >
                              {copiedKey === `all-${ord.id}` ? '已全部复制' : '全部复制'}
                            </button>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() => exportOrderKeys(ord)}
                            >
                              导出 TXT
                            </button>
                          </div>
                        </div>

                        <div className="kv-key-box">
                          {ord.deliveredKeys.map((k) => (
                            <div key={k.cardKeyId} className="kv-key-row">
                              <span className="kv-key-code">{k.keyCode}</span>
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                onClick={() => void copyText(k.keyCode, `k-${k.cardKeyId}`)}
                              >
                                {copiedKey === `k-${k.cardKeyId}` ? '已复制' : '复制'}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>
        </section>
      )}

      {wechatGuide && (
        <WeChatPayGuideModal
          orderNo={wechatGuide.payRes.orderNo}
          amountCents={wechatGuide.amountCents}
          onClose={() => setWechatGuide(null)}
          onVerifyPaid={() => {
            const targetOrderNo = wechatGuide.payRes.orderNo;
            setWechatGuide(null);
            void handleSyncPayStatus(targetOrderNo);
          }}
          onForceLaunch={() => {
            const payload = wechatGuide.payRes;
            setWechatGuide(null);
            launchAlipayPayment(payload);
          }}
        />
      )}
    </div>
  );
}
