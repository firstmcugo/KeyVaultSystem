import { useEffect, useRef, useState } from 'react';
import type {
  AlipayPayLaunchDTO,
  AlipayRuntimeStatusDTO,
  AuthUser,
  OrderDTO,
  OrderPricingPreviewDTO,
  ProductDTO,
} from '../../../shared/types';
import { api, ApiError, generateIdempotencyKey } from '../api/client';
import { useSiteConfig } from '../context/SiteConfigContext';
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
  onGoPendingOrders?: () => void;
  onMobileClose?: () => void;
  onStepChange?: (step: CheckoutStep) => void;
}

export function CheckoutPanel({
  product,
  user,
  onOpenAuth,
  onRefreshCatalog,
  onGoPendingOrders,
  onMobileClose,
  onStepChange,
}: CheckoutPanelProps) {
  const { config: siteConfig } = useSiteConfig();

  const [quantity, setQuantity] = useState(1);
  const [contactEmail, setContactEmail] = useState(user?.email ?? '');
  const [querySecret, setQuerySecret] = useState('');

  const [couponInput, setCouponInput] = useState('');
  const [appliedCouponCode, setAppliedCouponCode] = useState('');
  const [pricingPreview, setPricingPreview] = useState<OrderPricingPreviewDTO | null>(null);
  const [couponBusy, setCouponBusy] = useState(false);
  const [couponFeedback, setCouponFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);

  const [restockEmail, setRestockEmail] = useState(user?.email ?? '');
  const [restockBusy, setRestockBusy] = useState(false);
  const [restockFeedback, setRestockFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);

  const [alipayStatus, setAlipayStatus] = useState<AlipayRuntimeStatusDTO | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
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
  const canCheckout = Boolean(user) || siteConfig.allowGuestCheckout;

  useEffect(() => {
    api
      .getAlipayStatus()
      .then(setAlipayStatus)
      .catch(() => setAlipayStatus(null));
  }, []);

  useEffect(() => {
    if (user?.email) {
      if (!contactEmail) setContactEmail(user.email);
      if (!restockEmail) setRestockEmail(user.email);
    }
  }, [user, contactEmail, restockEmail]);

  useEffect(() => {
    if (!product) return;
    const maxAllowed = Math.min(product.stockCount, product.maxPerOrder);
    if (maxAllowed <= 0) {
      setQuantity(1);
    } else if (quantity > maxAllowed) {
      setQuantity(maxAllowed);
    }
  }, [product?.id, product?.stockCount, product?.maxPerOrder, quantity]);

  // Reset restock/coupon feedback when switching SKU
  useEffect(() => {
    setRestockFeedback(null);
    setCouponFeedback(null);
    setErrorMsg(null);
    setErrorCode(null);
  }, [product?.id]);

  // Keep live pricing preview synced with quantity, tier pricing, and applied coupon
  useEffect(() => {
    if (!product || product.stockCount <= 0 || step !== 'form') {
      setPricingPreview(null);
      return;
    }

    let cancelled = false;
    const hasTiers = Boolean(product.tierPricing && product.tierPricing.length > 0);
    if (!hasTiers && !appliedCouponCode) {
      setPricingPreview(null);
      return;
    }

    api
      .previewOrderPricing({
        productId: product.id,
        quantity,
        couponCode: appliedCouponCode || undefined,
      })
      .then((res) => {
        if (!cancelled) {
          setPricingPreview(res.pricing);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (appliedCouponCode) {
            setAppliedCouponCode('');
            setCouponFeedback({
              type: 'error',
              text: err instanceof ApiError ? err.message : '当前优惠码已不满足使用条件',
            });
          }
          setPricingPreview(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [product?.id, product?.stockCount, product?.tierPricing, quantity, appliedCouponCode, step]);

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
          setErrorCode(null);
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
  const rawSubtotalCents = product.priceCents * quantity;
  const totalCents = pricingPreview ? pricingPreview.finalAmountCents : rawSubtotalCents;
  const totalDiscountCents = pricingPreview ? pricingPreview.totalDiscountCents : 0;
  const tierRules = product.tierPricing ?? [];
  const usageUrl = siteConfig.cardKeyUsageUrl || CARD_KEY_USAGE_URL;

  const resetToForm = () => {
    setStep('form');
    setActiveOrder(null);
    setErrorMsg(null);
    setErrorCode(null);
    setNoticeMsg(null);
  };

  const handleApplyCoupon = async () => {
    const code = couponInput.trim().toUpperCase();
    setCouponFeedback(null);
    if (!code) {
      setAppliedCouponCode('');
      return;
    }
    setCouponBusy(true);
    try {
      const res = await api.previewOrderPricing({
        productId: product.id,
        quantity,
        couponCode: code,
      });
      setAppliedCouponCode(res.pricing.couponCode ?? code);
      setCouponInput(res.pricing.couponCode ?? code);
      setPricingPreview(res.pricing);
      setCouponFeedback({
        type: 'ok',
        text: `已使用优惠码 ${res.pricing.couponCode}（${res.pricing.couponName ?? '优惠'}），立减 ${formatYuan(res.pricing.couponDiscountCents)}`,
      });
    } catch (err) {
      setAppliedCouponCode('');
      setCouponFeedback({
        type: 'error',
        text: err instanceof ApiError ? err.message : '优惠码核验失败',
      });
    } finally {
      setCouponBusy(false);
    }
  };

  const handleClearCoupon = () => {
    setCouponInput('');
    setAppliedCouponCode('');
    setCouponFeedback(null);
  };

  const handleSubscribeRestock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restockEmail.trim() || restockBusy) return;
    setRestockBusy(true);
    setRestockFeedback(null);
    try {
      const res = await api.subscribeProductRestock(product.id, restockEmail.trim());
      setRestockFeedback({ type: 'ok', text: res.message });
    } catch (err) {
      setRestockFeedback({
        type: 'error',
        text: err instanceof ApiError ? err.message : '登记到货提醒失败，请稍后重试',
      });
    } finally {
      setRestockBusy(false);
    }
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
    if (!canCheckout) {
      onOpenAuth();
      return;
    }
    if (isSoldOut || submitting) return;

    if (!user && querySecret.trim().length < 4) {
      setErrorMsg('游客快捷下单需设置 4–32 位查单提取密码，以便后续在「查单提取」取回卡密');
      setErrorCode('GUEST_QUERY_SECRET_REQUIRED');
      return;
    }

    setErrorMsg(null);
    setErrorCode(null);
    setNoticeMsg(null);
    setSubmitting(true);

    try {
      const idemKey = generateIdempotencyKey();
      const res = await api.createOrder(
        {
          productId: product.id,
          quantity,
          contactEmail: contactEmail.trim(),
          ...(querySecret.trim() ? { querySecret: querySecret.trim() } : {}),
          ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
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
        setErrorCode(err.code);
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
      ...(activeOrder.discountCents && activeOrder.discountCents > 0
        ? [`已优惠: -${formatYuan(activeOrder.discountCents)}${activeOrder.couponCode ? ` (优惠码 ${activeOrder.couponCode})` : ''}`]
        : []),
      `发货时间: ${formatTime(activeOrder.deliveredAt)}`,
      ...(!isAcc ? [`卡密使用地址: ${usageUrl}`] : []),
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
                  <div>{errorMsg}</div>
                  {errorCode === 'TOO_MANY_PENDING_ORDERS' && user && onGoPendingOrders && (
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle kv-btn-sm"
                      style={{ marginTop: 8 }}
                      onClick={() => {
                        onMobileClose?.();
                        onGoPendingOrders();
                      }}
                    >
                      前往待支付订单处理 →
                    </button>
                  )}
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
                <div className="kv-restock-box">
                  <div className="kv-alert kv-alert-error">
                    该规格当前可用余额为 <strong>0 {unitLabel}</strong>，系统已暂停下单。登记邮箱后，管理员一旦补货系统将第一时间发信通知您。
                  </div>

                  {restockFeedback && (
                    <div
                      className={`kv-alert ${restockFeedback.type === 'ok' ? 'kv-alert-ok' : 'kv-alert-error'}`}
                    >
                      {restockFeedback.text}
                    </div>
                  )}

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="restock-notify-email">
                      到货自动通知邮箱
                    </label>
                    <div className="kv-code-row">
                      <input
                        id="restock-notify-email"
                        className="kv-input"
                        style={{ height: 36 }}
                        type="email"
                        placeholder="name@example.com"
                        value={restockEmail}
                        onChange={(e) => setRestockEmail(e.target.value)}
                      />
                      <button
                        type="button"
                        className="kv-btn kv-btn-primary kv-btn-sm"
                        style={{ flexShrink: 0, height: 36 }}
                        disabled={restockBusy || !restockEmail.trim()}
                        onClick={(e) => void handleSubscribeRestock(e)}
                      >
                        {restockBusy ? '登记中...' : '到货提醒'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : !canCheckout ? (
                <div className="kv-alert kv-alert-warn">
                  购买卡密需先使用账号密码登录。登录后即可下单支付，并在顶部「订单管理」实时查看 5 分钟取消倒计时与已发放卡密。
                </div>
              ) : (
                <>
                  {!user && siteConfig.allowGuestCheckout && (
                    <div className="kv-guest-banner">
                      <span>游客快捷下单模式：付款后卡密将自动展示并发送至下方邮箱。</span>
                      <button
                        type="button"
                        className="kv-link-btn"
                        onClick={onOpenAuth}
                      >
                        登录账号同步管理 →
                      </button>
                    </div>
                  )}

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

                  {tierRules.length > 0 && (
                    <div className="kv-tier-box">
                      <span className="kv-tier-box-title">多件阶梯折扣</span>
                      <div className="kv-tier-pill-row">
                        {tierRules.map((rule) => {
                          const active = pricingPreview?.appliedTierRule?.minQty === rule.minQty;
                          const canReach = rule.minQty <= maxAllowed;
                          return (
                            <button
                              key={rule.minQty}
                              type="button"
                              disabled={!canReach}
                              className={`kv-tier-pill kv-tier-pill-btn mono ${active ? 'is-active' : ''}`}
                              onClick={() => setQuantity(rule.minQty)}
                              title={canReach ? `点击选满 ${rule.minQty} ${unitLabel}` : '当前可用库存不足该档位'}
                            >
                              满 {rule.minQty} {unitLabel} {(rule.discountPercent / 10).toFixed(rule.discountPercent % 10 === 0 ? 0 : 1)} 折
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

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
                        {user ? '查单提取密码（已登录可留空）' : '查单提取密码（4–32 位必填）'}
                      </label>
                      <input
                        id="checkout-secret"
                        className="kv-input mono"
                        style={{ height: 36 }}
                        type="password"
                        required={!user}
                        minLength={user ? undefined : 4}
                        maxLength={32}
                        placeholder={user ? '留空则由账号直接免密提取' : '用于后续自助查单'}
                        value={querySecret}
                        onChange={(e) => setQuerySecret(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="checkout-coupon">
                      优惠码（可选）
                    </label>
                    <div className="kv-code-row">
                      <input
                        id="checkout-coupon"
                        className="kv-input mono"
                        style={{ height: 36, textTransform: 'uppercase' }}
                        placeholder="输入优惠码享受立减或折扣"
                        maxLength={40}
                        value={couponInput}
                        onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleApplyCoupon();
                          }
                        }}
                      />
                      {appliedCouponCode ? (
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          style={{ height: 36, flexShrink: 0 }}
                          onClick={handleClearCoupon}
                        >
                          移除
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          style={{ height: 36, flexShrink: 0 }}
                          disabled={couponBusy || !couponInput.trim()}
                          onClick={() => void handleApplyCoupon()}
                        >
                          {couponBusy ? '核验中...' : '核验使用'}
                        </button>
                      )}
                    </div>
                    {couponFeedback && (
                      <div
                        className={`kv-coupon-msg ${couponFeedback.type === 'ok' ? 'is-ok' : 'is-error'}`}
                      >
                        {couponFeedback.text}
                      </div>
                    )}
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
              {!isSoldOut && canCheckout && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {totalDiscountCents > 0 && pricingPreview && (
                    <div className="kv-discount-breakdown mono">
                      <span>原价 {formatYuan(pricingPreview.originalAmountCents)}</span>
                      {pricingPreview.tierDiscountCents > 0 && (
                        <span>阶梯折 -{formatYuan(pricingPreview.tierDiscountCents)}</span>
                      )}
                      {pricingPreview.couponDiscountCents > 0 && (
                        <span>优惠码 -{formatYuan(pricingPreview.couponDiscountCents)}</span>
                      )}
                    </div>
                  )}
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
                </div>
              )}

              {!isSoldOut && !canCheckout ? (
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
                {activeOrder.discountCents && activeOrder.discountCents > 0 ? (
                  <div className="kv-kv-row">
                    <span className="k">已享优惠</span>
                    <span className="v mono" style={{ color: 'var(--kv-led-ok)' }}>
                      -{formatYuan(activeOrder.discountCents)}
                      {activeOrder.couponCode ? ` (${activeOrder.couponCode})` : ''}
                    </span>
                  </div>
                ) : null}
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
