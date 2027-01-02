import { useEffect, useRef, useState } from 'react';
import type {
  AlipayPayLaunchDTO,
  AlipayRuntimeStatusDTO,
  AuthUser,
  OrderDTO,
  ProductDTO,
} from '../../../shared/types';
import { api, ApiError, generateIdempotencyKey } from '../api/client';
import {
  downloadTextFile,
  emailNotificationStatusLabel,
  formatTime,
  formatYuan,
  productTypeUnit,
} from '../utils/format';
import {
  detectAlipayClientType,
  isMobileBrowser,
  isWeChatBrowser,
  launchAlipayPayment,
} from '../utils/alipayLauncher';
import { CARD_KEY_USAGE_URL, CardKeyUsageBox } from './CardKeyUsageBox';
import { SheerIdGuideButton } from './SheerIdVideoModal';
import { WeChatPayGuideModal } from './WeChatPayGuideModal';

export type CheckoutStep = 'form' | 'pending_payment' | 'delivered';

interface CheckoutPanelProps {
  product: ProductDTO | null;
  user: AuthUser | null;
  onOpenAuth: () => void;
  onRefreshCatalog: () => void;
  onMobileClose?: () => void;
  onStepChange?: (step: CheckoutStep) => void;
}

export function CheckoutPanel({
  product,
  user,
  onOpenAuth,
  onRefreshCatalog,
  onMobileClose,
  onStepChange,
}: CheckoutPanelProps) {
  const [quantity, setQuantity] = useState(1);
  const [contactEmail, setContactEmail] = useState(user?.email ?? '');
  const [querySecret, setQuerySecret] = useState('');

  const [alipayStatus, setAlipayStatus] = useState<AlipayRuntimeStatusDTO | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [step, setStep] = useState<CheckoutStep>('form');
  const [activeOrder, setActiveOrder] = useState<OrderDTO | null>(null);
  const [countdownSec, setCountdownSec] = useState<number>(0);
  const [copiedKeyId, setCopiedKeyId] = useState<number | 'all' | null>(null);
  const [wechatGuide, setWechatGuide] = useState<{
    payRes: AlipayPayLaunchDTO;
    amountCents: number;
  } | null>(null);
  const lastAutoSyncAtRef = useRef(0);

  const isMobile = isMobileBrowser();
  const isWeChat = isWeChatBrowser();
  const willUseMobileApp = isMobile && (alipayStatus?.mobileWapEnabled ?? true);

  useEffect(() => {
    api
      .getAlipayStatus()
      .then(setAlipayStatus)
      .catch(() => setAlipayStatus(null));
  }, []);

  useEffect(() => {
    if (user?.email && !contactEmail) {
      setContactEmail(user.email);
    }
  }, [user, contactEmail]);

  useEffect(() => {
    if (!product) return;
    const maxAllowed = Math.min(product.stockCount, product.maxPerOrder);
    if (maxAllowed <= 0) {
      setQuantity(1);
    } else if (quantity > maxAllowed) {
      setQuantity(maxAllowed);
    }
  }, [product?.id, product?.stockCount, product?.maxPerOrder, quantity]);

  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);

  useEffect(() => {
    if (step !== 'pending_payment' || !activeOrder) return;
    const updateClock = () => {
      const remain = Math.max(
        0,
        Math.floor((new Date(activeOrder.expiresAt).getTime() - Date.now()) / 1000)
      );
      setCountdownSec(remain);
    };
    updateClock();
    const timer = setInterval(updateClock, 1000);
    return () => clearInterval(timer);
  }, [step, activeOrder]);

  // Silently re-query Alipay when buyer switches back to the browser from the mobile Alipay App
  useEffect(() => {
    if (step !== 'pending_payment' || !activeOrder) return;

    const silentSyncOnReturn = async () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastAutoSyncAtRef.current < 3000) return;
      lastAutoSyncAtRef.current = now;
      try {
        const res = await api.queryAlipayOrder({
          orderNo: activeOrder.orderNo,
          querySecret: querySecret.trim() || undefined,
        });
        if (res.businessState === 'PAID') {
          setActiveOrder(res.order);
          setStep('delivered');
          setErrorMsg(null);
          setNoticeMsg(res.message);
          setWechatGuide(null);
          onRefreshCatalog();
        } else if (res.businessState === 'CLOSED') {
          setStep('form');
          setActiveOrder(null);
          setWechatGuide(null);
          onRefreshCatalog();
        }
      } catch {
        // Silent background check; user can still click manual verify button
      }
    };

    const onVisibility = () => {
      void silentSyncOnReturn();
    };
    const onPageShow = () => {
      void silentSyncOnReturn();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [step, activeOrder, querySecret, onRefreshCatalog]);

  if (!product) {
    return (
      <aside className="kv-panel kv-checkout-panel" aria-label="即时下单终端">
        <div className="kv-sheet-handle" aria-hidden="true" />
        <div className="kv-checkout-head">
          <span className="kv-panel-title">即时下单终端</span>
          {onMobileClose && (
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm kv-sheet-close-btn"
              onClick={onMobileClose}
            >
              关闭
            </button>
          )}
        </div>
        <div className="kv-checkout-body">
          <p style={{ color: 'var(--kv-ink-muted)', fontSize: 13 }}>
            请在左侧在售卡密规格列表中选择一项商品。
          </p>
        </div>
      </aside>
    );
  }

  const maxAllowed = Math.min(product.stockCount, product.maxPerOrder);
  const isSoldOut = product.stockCount <= 0;
  const isAccount = product.productType === 'account';
  const unitLabel = productTypeUnit(product.productType);
  const totalCents = product.priceCents * quantity;

  const resetToForm = () => {
    setStep('form');
    setActiveOrder(null);
    setErrorMsg(null);
    setNoticeMsg(null);
  };

  const launchAlipayCashier = async (orderNo: string, amountCents?: number) => {
    const payRes = await api.createAlipayPagePay({
      orderNo,
      querySecret: querySecret.trim() || undefined,
      clientType: detectAlipayClientType(),
    });
    if (isWeChat) {
      setWechatGuide({ payRes, amountCents: amountCents ?? totalCents });
      setNoticeMsg(
        '当前在微信内置浏览器中，无法直接唤起手机支付宝 App，请点击右上角选择「在默认浏览器中打开」完成付款。'
      );
      return;
    }
    setNoticeMsg(
      payRes.payChannel === 'wap'
        ? '正在唤起手机支付宝 App，请完成付款...'
        : '正在为您提交支付宝收银台表单，请在新页面完成付款...'
    );
    launchAlipayPayment(payRes);
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onOpenAuth();
      return;
    }
    if (isSoldOut || submitting) return;

    setErrorMsg(null);
    setNoticeMsg(null);
    setSubmitting(true);

    try {
      const idemKey = generateIdempotencyKey();
      const res = await api.createOrder(
        {
          productId: product.id,
          quantity,
          contactEmail: contactEmail.trim(),
          querySecret: querySecret.trim(),
          paymentChannel: 'alipay',
        },
        idemKey
      );
      setActiveOrder(res.order);
      setStep('pending_payment');
      onRefreshCatalog();

      try {
        await launchAlipayCashier(res.order.orderNo, res.order.totalAmountCents);
      } catch (payErr) {
        // Payment launch failed before redirecting to Alipay -> immediately release locked stock
        let released = false;
        try {
          await api.cancelOrder(res.order.orderNo, querySecret.trim() || undefined);
          released = true;
          setActiveOrder(null);
          setStep('form');
          onRefreshCatalog();
        } catch {
          // Keep pending_payment state so buyer can manually cancel or retry
        }
        const reason =
          payErr instanceof ApiError ? payErr.message : '拉起支付宝收银台失败';
        setErrorMsg(
          released
            ? `${reason}。已自动取消本次未付款订单并恢复库存，未扣减余额。`
            : `${reason}。可点击下方「取消订单并释放已锁库存」立即恢复库存。`
        );
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMsg(err.message);
        if (err.status === 409) {
          onRefreshCatalog();
        }
      } else {
        setErrorMsg('网络异常，请稍后重试');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRelaunchCashier = async () => {
    if (!activeOrder || submitting) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await launchAlipayCashier(activeOrder.orderNo, activeOrder.totalAmountCents);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '拉起支付宝收银台失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleQueryAlipayStatus = async () => {
    if (!activeOrder || submitting) return;
    setErrorMsg(null);
    setNoticeMsg(null);
    setSubmitting(true);
    try {
      const res = await api.queryAlipayOrder({
        orderNo: activeOrder.orderNo,
        querySecret: querySecret.trim() || undefined,
      });
      setActiveOrder(res.order);
      if (res.businessState === 'PAID') {
        setStep('delivered');
        setNoticeMsg(res.message);
        onRefreshCatalog();
      } else if (res.businessState === 'CLOSED') {
        setStep('form');
        setActiveOrder(null);
        setErrorMsg('交易不存在');
        onRefreshCatalog();
      } else {
        setErrorMsg('交易不存在');
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '查询支付宝支付状态失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelOrder = async () => {
    if (!activeOrder || submitting) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const res = await api.cancelOrder(activeOrder.orderNo, querySecret.trim() || undefined);
      setNoticeMsg(res.message);
      setStep('form');
      setActiveOrder(null);
      onRefreshCatalog();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '关闭订单失败');
    } finally {
      setSubmitting(false);
    }
  };

  const copyText = async (text: string, marker: number | 'all') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKeyId(marker);
      setTimeout(() => setCopiedKeyId(null), 1600);
    } catch {
      setErrorMsg('浏览器剪贴板受限，请手动选中复制或导出 TXT 文件');
    }
  };

  const exportDeliveredTxt = () => {
    if (!activeOrder?.deliveredKeys?.length) return;
    const isAcc = activeOrder.productType === 'account';
    const lines = [
      `淘淘快递员 ${isAcc ? '成品号自动发货凭证' : '自动发卡凭证'}`,
      `订单号: ${activeOrder.orderNo}`,
      `支付方式: 支付宝 (Alipay)`,
      `支付宝交易号: ${activeOrder.paymentTradeNo ?? ''}`,
      `商品: ${activeOrder.productName} (${activeOrder.skuCode})`,
      `数量: ${activeOrder.quantity} ${productTypeUnit(activeOrder.productType)} | 实付: ${formatYuan(activeOrder.totalAmountCents)}`,
      `发货时间: ${formatTime(activeOrder.deliveredAt)}`,
      ...(!isAcc ? [`卡密使用地址: ${CARD_KEY_USAGE_URL}`] : []),
      `----------------------------------------`,
      ...activeOrder.deliveredKeys.map((k, idx) => `${idx + 1}. ${k.keyCode}`),
    ];
    downloadTextFile(`${activeOrder.orderNo}-${isAcc ? 'accounts' : 'keys'}.txt`, lines.join('\n'));
  };

  const formatCountdown = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <aside className="kv-panel kv-checkout-panel" aria-label="即时下单与自动发货终端">
      <div className="kv-sheet-handle" aria-hidden="true" />
      <div className="kv-checkout-head">
        <span className="kv-panel-title">
          {step === 'form'
            ? '即时下单终端'
            : step === 'pending_payment'
              ? '支付宝收银台状态'
              : '自动发货凭证'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            className="mono"
            style={{
              fontSize: 12,
              color: 'var(--kv-ink-muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {step === 'form' ? product.skuCode : activeOrder?.orderNo}
          </span>
          {onMobileClose && (
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm kv-sheet-close-btn"
              onClick={onMobileClose}
            >
              关闭
            </button>
          )}
        </div>
      </div>

      <div className="kv-checkout-body kv-checkout-scroll">
        {step === 'form' && (
          <form onSubmit={handleCreateOrder} className="kv-checkout-form">
            <div className="kv-checkout-fields">
              {errorMsg && (
                <div className="kv-alert kv-alert-error" role="alert">
                  {errorMsg}
                </div>
              )}
              {noticeMsg && <div className="kv-alert kv-alert-ok">{noticeMsg}</div>}

              <div>
                <div
                  style={{
                    fontFamily: 'var(--kv-font-display)',
                    fontSize: 15.5,
                    fontWeight: 600,
                    letterSpacing: '-0.015em',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span>{product.name}</span>
                  {isAccount && <span className="kv-account-pill">成品号</span>}
                </div>
              </div>

              <div className="kv-checkout-summary-card">
                <div>
                  <div style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>单价</div>
                  <div
                    className="mono"
                    style={{ fontSize: 17, fontWeight: 600, marginTop: 2 }}
                  >
                    {formatYuan(product.priceCents)}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>当前实时余额</div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 17,
                      fontWeight: 600,
                      marginTop: 2,
                      color: isSoldOut ? 'var(--kv-led-off)' : 'var(--kv-led-ok)',
                    }}
                  >
                    {product.stockCount} {unitLabel}
                  </div>
                </div>
              </div>

              {isSoldOut ? (
                <div className="kv-alert kv-alert-error">
                  该规格当前可用余额为 <strong>0 {unitLabel}</strong>，系统已自动锁定下单入口。请选择其他有现货规格，待补货后页面将自动解锁。
                </div>
              ) : !user ? (
                <div className="kv-alert kv-alert-warn">
                  购买卡密需先使用账号密码登录。登录后即可下单支付，并在顶部「订单管理」实时查看 5 分钟取消倒计时与已发放卡密。
                </div>
              ) : (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div>
                      <div className="kv-label">购买数量</div>
                      <div style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                        单笔最多可选 {maxAllowed} {unitLabel}
                      </div>
                    </div>
                    <div className="kv-stepper">
                      <button
                        type="button"
                        aria-label="减少数量"
                        disabled={quantity <= 1}
                        onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                      >
                        -
                      </button>
                      <input
                        type="number"
                        min={1}
                        max={maxAllowed}
                        value={quantity}
                        aria-label="购买数量"
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (!Number.isNaN(v)) {
                            setQuantity(Math.min(Math.max(1, Math.floor(v)), maxAllowed));
                          }
                        }}
                      />
                      <button
                        type="button"
                        aria-label="增加数量"
                        disabled={quantity >= maxAllowed}
                        onClick={() => setQuantity((q) => Math.min(maxAllowed, q + 1))}
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="kv-checkout-input-row">
                    <div className="kv-field">
                      <label className="kv-label" htmlFor="checkout-email">
                        接收与核对邮箱
                      </label>
                      <input
                        id="checkout-email"
                        className="kv-input"
                        style={{ height: 36 }}
                        type="email"
                        required
                        placeholder="name@example.com"
                        value={contactEmail}
                        onChange={(e) => setContactEmail(e.target.value)}
                      />
                    </div>

                    <div className="kv-field">
                      <label className="kv-label" htmlFor="checkout-secret">
                        查单提取密码（4–32 位）
                      </label>
                      <input
                        id="checkout-secret"
                        className="kv-input mono"
                        style={{ height: 36 }}
                        type="password"
                        required
                        minLength={4}
                        maxLength={32}
                        placeholder="自助查单提取码"
                        value={querySecret}
                        onChange={(e) => setQuerySecret(e.target.value)}
                      />
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 12px',
                      border: '1px solid var(--kv-border-subtle)',
                      borderRadius: 'var(--kv-radius-control)',
                      background: 'var(--kv-surface-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span
                        className={`kv-led ${
                          alipayStatus?.configured ? 'kv-led-ok' : 'kv-led-warn'
                        }`}
                        aria-hidden="true"
                      />
                      <span style={{ fontSize: 13.5, fontWeight: 500 }}>支付宝（Alipay）</span>
                    </div>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                      {alipayStatus?.configured
                        ? willUseMobileApp
                          ? alipayStatus.mode === 'sandbox'
                            ? '唤起支付宝 App · 沙箱'
                            : '自动唤起支付宝 App'
                          : alipayStatus.mode === 'sandbox'
                            ? '仅限支付宝 · 沙箱'
                            : '仅限支付宝'
                        : '仅限支付宝 · 待配置'}
                    </span>
                  </div>

                  {isWeChat && (
                    <div className="kv-alert kv-alert-warn">
                      检测到当前在微信内置浏览器中，微信会拦截拉起支付宝 App；建议先点右上角 ⋯ 选择「在默认浏览器中打开」后再下单付款。
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="kv-checkout-footer">
              {!isSoldOut && user && (
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 13, color: 'var(--kv-ink-muted)' }}>支付宝应付总额</span>
                  <span
                    style={{
                      fontFamily: 'var(--kv-font-display)',
                      fontVariantNumeric: 'tabular-nums',
                      fontSize: 24,
                      fontWeight: 600,
                      letterSpacing: '-0.025em',
                    }}
                  >
                    {formatYuan(totalCents)}
                  </span>
                </div>
              )}

              {!isSoldOut && !user ? (
                <button
                  type="button"
                  className="kv-btn kv-btn-primary kv-btn-lg"
                  onClick={onOpenAuth}
                >
                  登录账号密码后购买
                </button>
              ) : (
                <button
                  type="submit"
                  className="kv-btn kv-btn-primary kv-btn-lg"
                  disabled={isSoldOut || submitting}
                >
                  {isSoldOut
                    ? '库存余额不足，无法下单'
                    : submitting
                      ? willUseMobileApp
                        ? '正在锁库并唤起手机支付宝 App...'
                        : '正在锁库并拉起支付宝收银台...'
                      : willUseMobileApp
                        ? `拉起支付宝 App 下单（${formatYuan(totalCents)}）`
                        : `使用支付宝下单（${formatYuan(totalCents)}）`}
                </button>
              )}
            </div>
          </form>
        )}

        {step === 'pending_payment' && activeOrder && (
          <div className="kv-checkout-form">
            <div className="kv-checkout-fields">
              {errorMsg && (
                <div className="kv-alert kv-alert-error" role="alert">
                  {errorMsg}
                </div>
              )}
              {noticeMsg && <div className="kv-alert kv-alert-ok">{noticeMsg}</div>}

              <div
                style={{
                  borderRadius: 14,
                  padding: '12px 14px',
                  background: 'var(--kv-surface-subtle)',
                }}
              >
                <div className="kv-kv-row">
                  <span className="k">支付通道</span>
                  <span className="v mono">支付宝 ALIPAY</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">订单编号</span>
                  <span className="v mono">{activeOrder.orderNo}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">锁定商品</span>
                  <span className="v">
                    {activeOrder.productName} × {activeOrder.quantity}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">支付宝应付金额</span>
                  <span className="v mono" style={{ fontSize: 18 }}>
                    {formatYuan(activeOrder.totalAmountCents)}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">锁库剩余时限</span>
                  <span
                    className="v mono"
                    style={{ color: countdownSec <= 60 ? 'var(--kv-led-off)' : 'var(--kv-accent)' }}
                  >
                    {countdownSec > 0 ? formatCountdown(countdownSec) : '已超时'}
                  </span>
                </div>
              </div>

              <div className="kv-alert kv-alert-warn">
                订单已生成，请在倒计时结束前完成支付宝付款，付款成功后将自动发货。
              </div>
            </div>

            <div className="kv-checkout-footer">
              <button
                type="button"
                className="kv-btn kv-btn-primary kv-btn-lg"
                disabled={submitting || countdownSec <= 0}
                onClick={handleRelaunchCashier}
              >
                {submitting
                  ? willUseMobileApp
                    ? '正在唤起手机支付宝 App...'
                    : '正在生成支付宝支付表单...'
                  : willUseMobileApp
                    ? '拉起手机支付宝 App 付款'
                    : '前往支付宝收银台付款'}
              </button>

              <button
                type="button"
                className="kv-btn kv-btn-lg"
                disabled={submitting}
                onClick={handleQueryAlipayStatus}
              >
                {submitting ? '正在向支付宝查询状态...' : '我已完成付款 · 主动查询并自动发货'}
              </button>

              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-lg"
                disabled={submitting}
                onClick={handleCancelOrder}
              >
                关闭交易并释放已锁库存
              </button>
            </div>
          </div>
        )}

        {step === 'delivered' && activeOrder && (
          <div className="kv-checkout-form">
            <div className="kv-checkout-fields">
              {noticeMsg && <div className="kv-alert kv-alert-ok">{noticeMsg}</div>}

              <div
                style={{
                  borderRadius: 14,
                  padding: '10px 14px',
                  background: 'var(--kv-surface-subtle)',
                }}
              >
                <div className="kv-kv-row">
                  <span className="k">订单号</span>
                  <span className="v mono">{activeOrder.orderNo}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">支付交易号</span>
                  <span className="v mono" style={{ fontSize: 12 }}>
                    {activeOrder.paymentTradeNo}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">实付 / 数量</span>
                  <span className="v mono">
                    {formatYuan(activeOrder.totalAmountCents)} / {activeOrder.quantity}{' '}
                    {productTypeUnit(activeOrder.productType)}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">接收与核对邮箱</span>
                  <span className="v mono" style={{ fontSize: 12 }}>
                    {activeOrder.contactEmail}
                    {activeOrder.emailNotification
                      ? ` · ${emailNotificationStatusLabel(activeOrder.emailNotification.status).text}`
                      : ''}
                  </span>
                </div>
              </div>

              {activeOrder.productType === 'card_key' ? (
                <CardKeyUsageBox compact />
              ) : (
                <SheerIdGuideButton variant="card" compact />
              )}

              <div>
                <div className="kv-key-header">
                  <span className="kv-label">
                    {activeOrder.productType === 'account'
                      ? '自动发放的成品号账号密码'
                      : '自动发放的卡密明文'}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle kv-btn-sm"
                      onClick={() =>
                        copyText(
                          (activeOrder.deliveredKeys ?? []).map((k) => k.keyCode).join('\n'),
                          'all'
                        )
                      }
                    >
                      {copiedKeyId === 'all' ? '已全部复制' : '全部复制'}
                    </button>
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle kv-btn-sm"
                      onClick={exportDeliveredTxt}
                    >
                      导出 TXT
                    </button>
                  </div>
                </div>

                <div className="kv-key-box">
                  {(activeOrder.deliveredKeys ?? []).map((item) => (
                    <div key={item.cardKeyId} className="kv-key-row">
                      <span className="kv-key-code">{item.keyCode}</span>
                      <button
                        type="button"
                        className="kv-btn kv-btn-subtle kv-btn-sm"
                        onClick={() => copyText(item.keyCode, item.cardKeyId)}
                      >
                        {copiedKeyId === item.cardKeyId ? '已复制' : '复制'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="kv-checkout-footer">
              <button
                type="button"
                className="kv-btn kv-btn-primary kv-btn-lg"
                onClick={resetToForm}
              >
                继续购买
              </button>
            </div>
          </div>
        )}
      </div>

      {wechatGuide && (
        <WeChatPayGuideModal
          orderNo={wechatGuide.payRes.orderNo}
          amountCents={wechatGuide.amountCents}
          onClose={() => setWechatGuide(null)}
          onVerifyPaid={() => {
            setWechatGuide(null);
            void handleQueryAlipayStatus();
          }}
          onForceLaunch={() => {
            const payload = wechatGuide.payRes;
            setWechatGuide(null);
            launchAlipayPayment(payload);
          }}
        />
      )}
    </aside>
  );
}
