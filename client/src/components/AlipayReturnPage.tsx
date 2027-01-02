import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AlipayQueryResultDTO } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { useSiteConfig } from '../context/SiteConfigContext';
import {
  downloadTextFile,
  emailNotificationStatusLabel,
  formatTime,
  formatYuan,
  orderStatusLabel,
} from '../utils/format';
import { clearPendingAlipayReturn } from '../utils/alipayLauncher';
import {
  CARD_KEY_USAGE_URL,
  CardKeyUsageBox,
  isOrderPurchaseCompleted,
} from './CardKeyUsageBox';
import { SheerIdGuideButton } from './SheerIdVideoModal';

interface AlipayReturnPageProps {
  onGoStore: () => void;
  onGoLookup: () => void;
  onGoOrderManage: (subTab: 'completed' | 'pending') => void;
  onRefreshCatalog: () => void;
}

export function AlipayReturnPage({
  onGoStore,
  onGoLookup,
  onGoOrderManage,
  onRefreshCatalog,
}: AlipayReturnPageProps) {
  const { config: siteConfig } = useSiteConfig();
  const searchString = window.location.search;

  const queryParams = useMemo(() => {
    const sp = new URLSearchParams(searchString);
    const record: Record<string, string> = {};
    sp.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }, [searchString]);

  const hasReturnContext = Boolean(queryParams.out_trade_no || queryParams.sign);

  const [verifying, setVerifying] = useState(hasReturnContext);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<AlipayQueryResultDTO | null>(null);
  const [copiedId, setCopiedId] = useState<number | 'all' | null>(null);

  // Keep latest callbacks in refs so App re-renders (e.g. SSE stock ticks) NEVER re-trigger verification
  const refreshCatalogRef = useRef(onRefreshCatalog);
  refreshCatalogRef.current = onRefreshCatalog;
  const goOrderManageRef = useRef(onGoOrderManage);
  goOrderManageRef.current = onGoOrderManage;

  // Guard against React StrictMode double-invoke & redundant requests for the same return query string
  const autoVerifiedSearchRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const runVerify = useCallback(async () => {
    if (!hasReturnContext || inFlightRef.current) return;
    inFlightRef.current = true;
    clearPendingAlipayReturn();
    setVerifying(true);
    setErrorMsg(null);
    try {
      const res = await api.verifyAlipayReturn(queryParams);
      setResult(res);
      if (res.businessState === 'PAID') {
        refreshCatalogRef.current();
      } else if (res.businessState === 'PENDING_PAYMENT') {
        // Returned from Alipay without completing payment -> jump straight to Order Management (Pending)
        goOrderManageRef.current('pending');
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? err.message
          : '无法完成支付宝同步回跳核验，请前往「查单提取」主动查询订单状态'
      );
    } finally {
      inFlightRef.current = false;
      setVerifying(false);
    }
  }, [hasReturnContext, queryParams]);

  useEffect(() => {
    if (!hasReturnContext) return;
    if (autoVerifiedSearchRef.current === searchString) return;
    autoVerifiedSearchRef.current = searchString;
    void runVerify();
  }, [hasReturnContext, searchString, runVerify]);

  const copyText = async (text: string, marker: number | 'all') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(marker);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="kv-page-flex" style={{ alignItems: 'center' }}>
      <section className="kv-panel kv-scroll-panel" style={{ width: '100%', maxWidth: 680 }}>
        <div className="kv-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              className={`kv-led ${
                result?.businessState === 'PAID'
                  ? 'kv-led-ok'
                  : errorMsg
                    ? 'kv-led-off'
                    : 'kv-led-accent'
              }`}
              aria-hidden="true"
            />
            <span className="kv-panel-title">支付宝支付结果同步回跳页</span>
          </div>
        </div>

        <div
          className="kv-panel-body kv-scroll-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
        >
          {!hasReturnContext ? (
            <>
              <div className="kv-alert">
                当前未携带支付宝同步回跳参数。若你已完成支付宝付款，请通过「查单提取」输入订单号和提取密码向服务端查询并领取卡密。
              </div>
              <div className="kv-return-actions">
                <button type="button" className="kv-btn kv-btn-primary" onClick={onGoStore}>
                  返回发卡柜台
                </button>
                <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoLookup}>
                  前往查单提取
                </button>
              </div>
            </>
          ) : verifying && !result ? (
            <div className="kv-alert kv-alert-warn">
              正在核验支付宝付款结果，请稍候...
            </div>
          ) : errorMsg ? (
            <>
              <div className="kv-alert kv-alert-error" role="alert">
                {errorMsg}
              </div>
              <div className="kv-return-actions">
                <button
                  type="button"
                  className="kv-btn kv-btn-primary"
                  disabled={verifying}
                  onClick={() => void runVerify()}
                >
                  {verifying ? '核验中...' : '重新向服务端核验'}
                </button>
                <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoLookup}>
                  前往查单提取
                </button>
                <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoStore}>
                  返回发卡柜台
                </button>
              </div>
            </>
          ) : result ? (
            <>
              <div
                className={`kv-alert ${
                  result.businessState === 'PAID'
                    ? 'kv-alert-ok'
                    : result.businessState === 'CLOSED'
                      ? 'kv-alert-error'
                      : 'kv-alert-warn'
                }`}
              >
                {result.message}
              </div>

              <div
                style={{
                  border: '1px solid var(--kv-border)',
                  borderRadius: 'var(--kv-radius-control)',
                  padding: '12px',
                  background: 'var(--kv-ground)',
                }}
              >
                <div className="kv-kv-row">
                  <span className="k">商户订单号</span>
                  <span className="v mono">{result.order.orderNo}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">支付宝交易号</span>
                  <span className="v mono">
                    {result.alipayTradeNo || result.order.paymentTradeNo || '—'}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">商品与数量</span>
                  <span className="v">
                    {result.order.productName} × {result.order.quantity}
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">订单金额</span>
                  <span className="v mono">{formatYuan(result.order.totalAmountCents)}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">接收与核对邮箱</span>
                  <span className="v mono">{result.order.contactEmail}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">核验状态</span>
                  <span className="v">{orderStatusLabel(result.order.status).text}</span>
                </div>
                {result.order.emailNotification && (
                  <div className="kv-kv-row">
                    <span className="k">订单邮件通知</span>
                    <span className="v">
                      {result.order.emailNotification.status === 'sent'
                        ? `已发送至 ${result.order.emailNotification.recipientEmail}`
                        : result.order.emailNotification.status === 'pending'
                          ? `正在发送至 ${result.order.emailNotification.recipientEmail}`
                          : result.order.emailNotification.status === 'skipped_unconfigured'
                            ? '暂未发信（服务端未配置 SMTP，请在本页保存卡密）'
                            : `${emailNotificationStatusLabel(result.order.emailNotification.status).text}（系统将自动重试，请先在本页保存卡密）`}
                    </span>
                  </div>
                )}
              </div>

              {(result.businessState === 'PAID' || isOrderPurchaseCompleted(result.order)) &&
                (result.order.productType === 'card_key' ? (
                  <CardKeyUsageBox />
                ) : (
                  <SheerIdGuideButton variant="card" />
                ))}

              {result.order.deliveredKeys && result.order.deliveredKeys.length > 0 && (
                <div>
                  <div className="kv-key-header">
                    <span className="kv-label">
                      {result.order.productType === 'account'
                        ? '自动发放的成品号账号密码'
                        : '自动发放的卡密明文'}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="kv-btn kv-btn-subtle kv-btn-sm"
                        onClick={() =>
                          copyText(
                            result.order.deliveredKeys!.map((k) => k.keyCode).join('\n'),
                            'all'
                          )
                        }
                      >
                        {copiedId === 'all' ? '已全部复制' : '全部复制'}
                      </button>
                      <button
                        type="button"
                        className="kv-btn kv-btn-subtle kv-btn-sm"
                        onClick={() => {
                          const isAcc = result.order.productType === 'account';
                          const lines = [
                            `淘淘快递员 ${isAcc ? '成品号自动发货凭证' : '自动发卡凭证'}`,
                            `订单号: ${result.order.orderNo}`,
                            `支付宝交易号: ${result.order.paymentTradeNo ?? ''}`,
                            `发货时间: ${formatTime(result.order.deliveredAt)}`,
                            ...(!isAcc ? [`卡密使用地址: ${siteConfig.cardKeyUsageUrl || CARD_KEY_USAGE_URL}`] : []),
                            `----------------------------------------`,
                            ...result.order.deliveredKeys!.map((k, i) => `${i + 1}. ${k.keyCode}`),
                          ];
                          downloadTextFile(
                            `${result.order.orderNo}-${isAcc ? 'accounts' : 'keys'}.txt`,
                            lines.join('\n')
                          );
                        }}
                      >
                        导出 TXT
                      </button>
                    </div>
                  </div>
                  <div className="kv-key-box">
                    {result.order.deliveredKeys.map((k) => (
                      <div key={k.cardKeyId} className="kv-key-row">
                        <span className="kv-key-code">{k.keyCode}</span>
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          onClick={() => copyText(k.keyCode, k.cardKeyId)}
                        >
                          {copiedId === k.cardKeyId ? '已复制' : '复制'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="kv-return-actions">
                {result.businessState !== 'PAID' && (
                  <button
                    type="button"
                    className="kv-btn kv-btn-primary"
                    disabled={verifying}
                    onClick={() => void runVerify()}
                  >
                    {verifying ? '刷新查询中...' : '刷新支付宝支付状态'}
                  </button>
                )}
                <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoStore}>
                  返回发卡柜台
                </button>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle"
                  onClick={() =>
                    onGoOrderManage(result.businessState === 'PAID' ? 'completed' : 'pending')
                  }
                >
                  前往订单管理
                </button>
                <button type="button" className="kv-btn kv-btn-subtle" onClick={onGoLookup}>
                  查单提取
                </button>
              </div>
            </>
          ) : null}

          <div
            style={{
              fontSize: 12,
              color: 'var(--kv-ink-muted)',
              borderTop: '1px solid var(--kv-border)',
              paddingTop: 12,
            }}
          >
            安全提示：实际发货状态以支付宝最终付款核验结果为准，卡密发放后请妥善保管并切勿泄露。
          </div>
        </div>
      </section>
    </div>
  );
}
