import { useEffect, useState } from 'react';
import type { AuthUser, OrderDTO } from '../../../shared/types';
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
  CARD_KEY_USAGE_URL,
  CardKeyUsageBox,
  isOrderPurchaseCompleted,
} from './CardKeyUsageBox';
import { SheerIdGuideButton } from './SheerIdVideoModal';

interface OrderLookupViewProps {
  user: AuthUser | null;
}

export function OrderLookupView({ user }: OrderLookupViewProps) {
  const { config: siteConfig } = useSiteConfig();
  const [identifier, setIdentifier] = useState('');
  const [querySecret, setQuerySecret] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [foundOrders, setFoundOrders] = useState<OrderDTO[]>([]);
  const [syncingOrderNo, setSyncingOrderNo] = useState<string | null>(null);
  const [syncNoticeMap, setSyncNoticeMap] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [myOrders, setMyOrders] = useState<OrderDTO[]>([]);
  const [loadingMine, setLoadingMine] = useState(false);

  useEffect(() => {
    if (!user || user.role !== 'user') {
      setMyOrders([]);
      return;
    }
    setLoadingMine(true);
    api
      .getMyOrders()
      .then((res) => setMyOrders(res.orders))
      .catch(() => {})
      .finally(() => setLoadingMine(false));
  }, [user]);

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSyncNoticeMap({});
    setFoundOrders([]);
    setLoading(true);
    try {
      const res = await api.lookupOrder({
        identifier: identifier.trim(),
        querySecret: querySecret.trim() || undefined,
      });
      setFoundOrders(res.orders && res.orders.length > 0 ? res.orders : [res.order]);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '查单失败，请稍后再试');
    } finally {
      setLoading(false);
    }
  };

  const handleSyncAlipay = async (targetOrderNo: string) => {
    if (syncingOrderNo) return;
    setSyncingOrderNo(targetOrderNo);
    setErrorMsg(null);
    try {
      const res = await api.queryAlipayOrder({
        orderNo: targetOrderNo,
        querySecret: querySecret.trim() || undefined,
      });
      setFoundOrders((prev) =>
        prev.map((item) => (item.orderNo === targetOrderNo ? res.order : item))
      );
      setSyncNoticeMap((prev) => ({ ...prev, [targetOrderNo]: res.message }));
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '向支付宝查询支付状态失败');
    } finally {
      setSyncingOrderNo(null);
    }
  };

  const handleCopy = async (text: string, marker: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(marker);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  const showMyOrdersSection = Boolean(user && user.role === 'user');

  return (
    <div className="kv-page-flex">
      <section
        className={`kv-panel ${
          showMyOrdersSection
            ? `kv-lookup-top-panel ${foundOrders.length > 0 ? 'has-results' : ''}`
            : 'kv-scroll-panel'
        }`}
      >
        <div className="kv-panel-head">
          <span className="kv-panel-title">自助查单与卡密提取（支持订单号或接收邮箱 + 提取密码）</span>
        </div>
        <div
          className="kv-pin"
          style={{
            padding: '14px 16px',
            borderBottom: foundOrders.length > 0 ? '1px solid var(--kv-border-subtle)' : 'none',
          }}
        >
          <form onSubmit={handleLookup} className="kv-lookup-form">
            <div className="kv-field">
              <label className="kv-label" htmlFor="lookup-identifier">
                订单号或接收邮箱
              </label>
              <input
                id="lookup-identifier"
                className="kv-input mono"
                required
                placeholder="输入订单号（KV...）或下单接收邮箱"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
              />
            </div>

            <div className="kv-field">
              <label className="kv-label" htmlFor="lookup-secret">
                查单提取密码（已登录本人订单可留空）
              </label>
              <input
                id="lookup-secret"
                className="kv-input mono"
                type="password"
                placeholder="下单时设置的提取密码"
                value={querySecret}
                onChange={(e) => setQuerySecret(e.target.value)}
              />
            </div>

            <button type="submit" className="kv-btn kv-btn-primary" disabled={loading}>
              {loading ? '核验查询中...' : '查询订单'}
            </button>
          </form>

          {errorMsg && (
            <div className="kv-alert kv-alert-error" style={{ marginTop: 12 }}>
              {errorMsg}
            </div>
          )}
        </div>

        {foundOrders.length > 0 && (
          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 13,
                color: 'var(--kv-ink-secondary)',
              }}
            >
              <span>共核验匹配到 {foundOrders.length} 笔订单</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                已按创建时间倒序展示
              </span>
            </div>

            {foundOrders.map((foundOrder) => {
                const st = orderStatusLabel(foundOrder.status);
                const syncMsg = syncNoticeMap[foundOrder.orderNo];
                return (
                  <div
                    key={foundOrder.id}
                    style={{
                      border: '1px solid var(--kv-border-subtle)',
                      borderRadius: 'var(--kv-radius-card)',
                      padding: '16px 18px',
                      background: 'var(--kv-surface-hover)',
                    }}
                  >
                    <div className="kv-order-meta-grid is-flat">
                      <div>
                        <div className="kv-label">订单编号</div>
                        <div
                          className="mono"
                          style={{ fontSize: 14.5, fontWeight: 500, marginTop: 4, overflowWrap: 'anywhere' }}
                        >
                          {foundOrder.orderNo}
                        </div>
                        <div
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--kv-ink-muted)',
                            marginTop: 2,
                            overflowWrap: 'anywhere',
                          }}
                        >
                          邮箱：{foundOrder.contactEmail}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">商品规格</div>
                        <div style={{ fontSize: 14, fontWeight: 500, marginTop: 4 }}>
                          {foundOrder.productName} × {foundOrder.quantity}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">实付金额 / 下单时间</div>
                        <div className="mono" style={{ fontSize: 14, fontWeight: 500, marginTop: 4 }}>
                          {formatYuan(foundOrder.totalAmountCents)}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                          {formatTime(foundOrder.createdAt)}
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">订单状态</div>
                        <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          <span className={`kv-status-tag ${st.tone !== 'neutral' ? `is-${st.tone}` : ''}`}>
                            <span
                              className={`kv-led kv-led-${st.tone === 'neutral' ? 'accent' : st.tone}`}
                            />
                            <span>{st.text}</span>
                          </span>
                          {foundOrder.emailNotification && (() => {
                            const em = emailNotificationStatusLabel(foundOrder.emailNotification.status);
                            return (
                              <span
                                className={`kv-status-tag ${em.tone !== 'neutral' ? `is-${em.tone}` : ''}`}
                                title={
                                  foundOrder.emailNotification.sentAt
                                    ? `发送时间：${formatTime(foundOrder.emailNotification.sentAt)}`
                                    : (foundOrder.emailNotification.lastError ?? '')
                                }
                              >
                                <span
                                  className={`kv-led kv-led-${em.tone === 'neutral' ? 'accent' : em.tone}`}
                                />
                                <span>{em.text}</span>
                              </span>
                            );
                          })()}
                        </div>
                      </div>
                    </div>

                    {isOrderPurchaseCompleted(foundOrder) && (
                      <div style={{ marginBottom: 12 }}>
                        {foundOrder.productType === 'card_key' ? (
                          <CardKeyUsageBox />
                        ) : (
                          <SheerIdGuideButton variant="card" />
                        )}
                      </div>
                    )}

                    {foundOrder.deliveredKeys && foundOrder.deliveredKeys.length > 0 ? (
                      <div>
                        <div className="kv-key-header">
                          <span className="kv-label">
                            {foundOrder.productType === 'account'
                              ? `已发放成品号账号密码（共 ${foundOrder.deliveredKeys.length} 个）`
                              : `已发放卡密明细（共 ${foundOrder.deliveredKeys.length} 张）`}
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() =>
                                handleCopy(
                                  foundOrder.deliveredKeys!.map((k) => k.keyCode).join('\n'),
                                  `all-${foundOrder.orderNo}`
                                )
                              }
                            >
                              {copiedId === `all-${foundOrder.orderNo}` ? '已全部复制' : '全部复制'}
                            </button>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() => {
                                const isAcc = foundOrder.productType === 'account';
                                const lines = [
                                  `淘淘快递员 ${isAcc ? '成品号自动发货凭证' : '自动发卡凭证'}`,
                                  `订单号: ${foundOrder.orderNo}`,
                                  `支付宝交易号: ${foundOrder.paymentTradeNo ?? ''}`,
                                  `商品: ${foundOrder.productName} (${foundOrder.skuCode})`,
                                  `数量: ${foundOrder.quantity} ${productTypeUnit(foundOrder.productType)} | 实付: ${formatYuan(foundOrder.totalAmountCents)}`,
                                  `发货时间: ${formatTime(foundOrder.deliveredAt)}`,
                                  ...(!isAcc ? [`卡密使用地址: ${siteConfig.cardKeyUsageUrl || CARD_KEY_USAGE_URL}`] : []),
                                  `----------------------------------------`,
                                  ...foundOrder.deliveredKeys!.map((k, i) => `${i + 1}. ${k.keyCode}`),
                                ];
                                downloadTextFile(
                                  `${foundOrder.orderNo}-${isAcc ? 'accounts' : 'keys'}.txt`,
                                  lines.join('\n')
                                );
                              }}
                            >
                              导出 TXT
                            </button>
                          </div>
                        </div>
                        <div className="kv-key-box">
                          {foundOrder.deliveredKeys.map((k) => (
                            <div key={k.cardKeyId} className="kv-key-row">
                              <span className="kv-key-code">{k.keyCode}</span>
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                onClick={() => handleCopy(k.keyCode, String(k.cardKeyId))}
                              >
                                {copiedId === String(k.cardKeyId) ? '已复制' : '复制'}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {syncMsg && <div className="kv-alert kv-alert-ok">{syncMsg}</div>}
                        <div className="kv-alert">
                          当前订单状态为「{st.text}」，暂无可提取的已发货卡密。
                        </div>
                        {foundOrder.status === 'pending_payment' && (
                          <div>
                            <button
                              type="button"
                              className="kv-btn kv-btn-primary kv-btn-sm"
                              disabled={syncingOrderNo === foundOrder.orderNo}
                              onClick={() => void handleSyncAlipay(foundOrder.orderNo)}
                            >
                              {syncingOrderNo === foundOrder.orderNo
                                ? '正在向支付宝查询...'
                                : '主动向支付宝查询支付状态并自动发卡'}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
              );
            })}
          </div>
        )}
      </section>

      {showMyOrdersSection && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">
              我的账户历史订单（{user!.username.toLowerCase() === 'admin' ? '账号' : user!.username}）
            </span>
            <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
              {myOrders.length} 笔
            </span>
          </div>
          <div className="kv-table-scroll">
            {loadingMine ? (
              <div className="kv-panel-body" style={{ color: 'var(--kv-ink-secondary)' }}>
                正在加载历史订单...
              </div>
            ) : myOrders.length === 0 ? (
              <div className="kv-panel-body" style={{ color: 'var(--kv-ink-secondary)' }}>
                当前账号暂无下单记录。
              </div>
            ) : (
              <table className="kv-table">
                <thead>
                  <tr>
                    <th>订单号</th>
                    <th>商品名称</th>
                    <th className="kv-num-col">数量</th>
                    <th className="kv-num-col">金额</th>
                    <th>状态</th>
                    <th>已发卡密</th>
                    <th>创建时间</th>
                  </tr>
                </thead>
                <tbody>
                  {myOrders.map((ord) => {
                    const st = orderStatusLabel(ord.status);
                    return (
                      <tr key={ord.id}>
                        <td className="mono">{ord.orderNo}</td>
                        <td>{ord.productName}</td>
                        <td className="kv-num-col">{ord.quantity}</td>
                        <td className="kv-num-col">{formatYuan(ord.totalAmountCents)}</td>
                        <td>
                          <span className={`kv-status-tag ${st.tone !== 'neutral' ? `is-${st.tone}` : ''}`}>
                            <span
                              className={`kv-led kv-led-${st.tone === 'neutral' ? 'accent' : st.tone}`}
                            />
                            <span>{st.text}</span>
                          </span>
                        </td>
                        <td>
                          {ord.deliveredKeys && ord.deliveredKeys.length > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {ord.deliveredKeys.map((k) => (
                                <div
                                  key={k.cardKeyId}
                                  style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                                >
                                  <span className="mono" style={{ fontSize: 12 }}>
                                    {k.keyCode}
                                  </span>
                                  <button
                                    type="button"
                                    className="kv-btn kv-btn-subtle kv-btn-sm"
                                    style={{ height: 24, fontSize: 11 }}
                                    onClick={() => handleCopy(k.keyCode, `my-${k.cardKeyId}`)}
                                  >
                                    {copiedId === `my-${k.cardKeyId}` ? '已复制' : '复制'}
                                  </button>
                                </div>
                              ))}
                              {ord.productType === 'card_key' && (
                                <div className="kv-usage-inline">
                                  <span>使用地址：</span>
                                  <a
                                    href={CARD_KEY_USAGE_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mono kv-usage-link"
                                  >
                                    {CARD_KEY_USAGE_URL}
                                  </a>
                                </div>
                              )}
                              {isOrderPurchaseCompleted(ord) && (
                                <div style={{ marginTop: 4 }}>
                                  <SheerIdGuideButton variant="table" />
                                </div>
                              )}
                            </div>
                          ) : isOrderPurchaseCompleted(ord) ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                              {ord.productType === 'card_key' && (
                                <div className="kv-usage-inline" style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}>
                                  <span>使用地址：</span>
                                  <a
                                    href={CARD_KEY_USAGE_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mono kv-usage-link"
                                  >
                                    {CARD_KEY_USAGE_URL}
                                  </a>
                                </div>
                              )}
                              <div>
                                <SheerIdGuideButton variant="table" />
                              </div>
                            </div>
                          ) : (
                            <span style={{ color: 'var(--kv-ink-muted)' }}>—</span>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                          {formatTime(ord.createdAt)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
