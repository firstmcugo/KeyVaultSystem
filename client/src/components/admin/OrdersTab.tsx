import { useCallback, useEffect, useState } from 'react';
import type {
  AdminOrderNotificationRecordDTO,
  AdminRestockAlertSettingsDTO,
  DeliveredKeyItem,
  EmailRuntimeStatusDTO,
  OrderRefundDTO,
  StockoutNotificationRecordDTO,
} from '../../../../shared/types';
import { api, ApiError } from '../../api/client';
import {
  emailNotificationStatusLabel,
  formatTime,
  formatYuan,
  orderStatusLabel,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';

export type OrdersSubTab = 'orders' | 'users' | 'email';

interface OrdersTabProps {
  refreshSignal: number;
  initialSubTab?: OrdersSubTab;
  onNotice: (type: 'ok' | 'error', text: string) => void;
  onCatalogMutated: () => void;
}

export function OrdersTab({
  refreshSignal,
  initialSubTab,
  onNotice,
  onCatalogMutated,
}: OrdersTabProps) {
  const [ordersSubTab, setOrdersSubTab] = useState<OrdersSubTab>(initialSubTab ?? 'orders');
  const [orderStatusFilter, setOrderStatusFilter] = useState('all');
  const [orderSearchInput, setOrderSearchInput] = useState('');
  const [orderSearch, setOrderSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [orderPage, setOrderPage] = useState(1);
  const [orderPageSize, setOrderPageSize] = useState(10);
  const [ordersData, setOrdersData] = useState<Awaited<ReturnType<typeof api.getAdminOrders>> | null>(
    null
  );
  const [usersData, setUsersData] = useState<
    Awaited<ReturnType<typeof api.getAdminUsers>>['users']
  >([]);
  const [emailStatus, setEmailStatus] = useState<EmailRuntimeStatusDTO | null>(null);
  const [testEmailTo, setTestEmailTo] = useState('');
  const [testEmailBusy, setTestEmailBusy] = useState(false);
  const [restockSettings, setRestockSettings] = useState<AdminRestockAlertSettingsDTO | null>(null);
  const [restockEmailInput, setRestockEmailInput] = useState('');
  const [restockAlerts, setRestockAlerts] = useState<StockoutNotificationRecordDTO[]>([]);
  const [adminOrderAlerts, setAdminOrderAlerts] = useState<AdminOrderNotificationRecordDTO[]>([]);
  const [restockSaveBusy, setRestockSaveBusy] = useState(false);
  const [restockTestBusy, setRestockTestBusy] = useState(false);
  const [orderActionBusy, setOrderActionBusy] = useState<string | null>(null);

  // Refund modal state
  const [refundOrderTarget, setRefundOrderTarget] = useState<{
    orderNo: string;
    totalAmountCents: number;
    refundedAmountCents: number;
  } | null>(null);
  const [refundAmountYuan, setRefundAmountYuan] = useState('');
  const [refundReason, setRefundReason] = useState('管理员后台核验退款');
  const [refundOutRequestNo, setRefundOutRequestNo] = useState('');
  const [refundRecords, setRefundRecords] = useState<OrderRefundDTO[]>([]);

  // After-sales reissue modal state
  const [reissueTarget, setReissueTarget] = useState<{
    orderNo: string;
    skuCode: string;
    productName: string;
    contactEmail: string;
    quantity: number;
  } | null>(null);
  const [reissueQty, setReissueQty] = useState('1');
  const [reissueReason, setReissueReason] = useState('买家售后核验补发新库存');
  const [reissueResendEmail, setReissueResendEmail] = useState(true);
  const [reissueBusy, setReissueBusy] = useState(false);
  const [reissuedResult, setReissuedResult] = useState<DeliveredKeyItem[] | null>(null);
  const [reissueError, setReissueError] = useState<string | null>(null);
  const [copiedReissueId, setCopiedReissueId] = useState<number | 'all' | null>(null);

  useEffect(() => {
    if (initialSubTab) {
      setOrdersSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  const loadOrdersPage = useCallback(async () => {
    const oRes = await api.getAdminOrders({
      status: orderStatusFilter,
      search: orderSearch || undefined,
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      page: orderPage,
      pageSize: orderPageSize,
    });
    setOrdersData(oRes);
  }, [orderStatusFilter, orderSearch, startDate, endDate, orderPage, orderPageSize]);

  const loadRestockEmailSettings = useCallback(async () => {
    const res = await api.getAdminRestockEmailSettings().catch(() => null);
    if (res) {
      setRestockSettings(res.settings);
      setRestockEmailInput(res.settings.recipientEmail);
      setRestockAlerts(res.recentAlerts);
      setAdminOrderAlerts(res.recentOrderAlerts ?? []);
    }
  }, []);

  const loadUsersAndEmailStatus = useCallback(async () => {
    const [uRes, eRes, rRes] = await Promise.all([
      api.getAdminUsers(),
      api.getAdminEmailStatus().catch(() => null),
      api.getAdminRestockEmailSettings().catch(() => null),
    ]);
    setUsersData(uRes.users);
    if (eRes) setEmailStatus(eRes);
    if (rRes) {
      setRestockSettings(rRes.settings);
      setRestockEmailInput(rRes.settings.recipientEmail);
      setRestockAlerts(rRes.recentAlerts);
      setAdminOrderAlerts(rRes.recentOrderAlerts ?? []);
    }
  }, []);

  const loadAll = useCallback(async () => {
    await Promise.all([loadOrdersPage(), loadUsersAndEmailStatus()]);
  }, [loadOrdersPage, loadUsersAndEmailStatus]);

  useEffect(() => {
    loadUsersAndEmailStatus().catch((err) =>
      onNotice('error', err instanceof ApiError ? err.message : '加载用户与邮件配置失败')
    );
  }, [loadUsersAndEmailStatus, refreshSignal, onNotice]);

  useEffect(() => {
    loadOrdersPage().catch((err) =>
      onNotice('error', err instanceof ApiError ? err.message : '加载订单台账分页数据失败')
    );
  }, [loadOrdersPage, refreshSignal, onNotice]);

  const handleAdminQueryAlipay = async (orderNo: string) => {
    setOrderActionBusy(orderNo);
    try {
      const res = await api.adminQueryAlipayOrder(orderNo);
      onNotice('ok', `[${orderNo}] 支付宝查询：${res.message}`);
      await loadAll();
      onCatalogMutated();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '调用支付宝交易查询失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleAdminCloseAlipay = async (orderNo: string) => {
    setOrderActionBusy(orderNo);
    try {
      const res = await api.adminCloseAlipayOrder(orderNo);
      onNotice('ok', `[${orderNo}] ${res.message}`);
      await loadAll();
      onCatalogMutated();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '关闭支付宝交易失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleAdminResendEmail = async (orderNo: string) => {
    setOrderActionBusy(`email:${orderNo}`);
    try {
      const res = await api.adminResendOrderEmail(orderNo);
      onNotice(res.sent ? 'ok' : 'error', `[${orderNo}] ${res.message}`);
      await loadAll();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '重发订单邮件失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleSendTestEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testEmailTo.trim() || testEmailBusy) return;
    setTestEmailBusy(true);
    try {
      const res = await api.sendAdminTestEmail(testEmailTo.trim());
      onNotice('ok', res.message);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '测试邮件发送失败');
    } finally {
      setTestEmailBusy(false);
    }
  };

  const handleSaveRestockEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (restockSaveBusy) return;
    setRestockSaveBusy(true);
    try {
      const res = await api.updateAdminRestockEmailSettings(restockEmailInput.trim());
      setRestockSettings(res.settings);
      setRestockEmailInput(res.settings.recipientEmail);
      setRestockAlerts(res.recentAlerts);
      setAdminOrderAlerts(res.recentOrderAlerts ?? []);
      onNotice('ok', res.message);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '保存管理员通知邮箱失败');
    } finally {
      setRestockSaveBusy(false);
    }
  };

  const handleClearRestockEmail = async () => {
    if (restockSaveBusy) return;
    setRestockSaveBusy(true);
    try {
      const res = await api.updateAdminRestockEmailSettings('');
      setRestockSettings(res.settings);
      setRestockEmailInput('');
      setRestockAlerts(res.recentAlerts);
      setAdminOrderAlerts(res.recentOrderAlerts ?? []);
      onNotice('ok', res.message);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '清空管理员通知邮箱失败');
    } finally {
      setRestockSaveBusy(false);
    }
  };

  const handleSendRestockTestEmail = async () => {
    if (restockTestBusy) return;
    setRestockTestBusy(true);
    try {
      const target = restockEmailInput.trim() || restockSettings?.recipientEmail || undefined;
      const res = await api.sendAdminRestockTestEmail(target);
      onNotice('ok', res.message);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '发送测试补货提醒邮件失败');
    } finally {
      setRestockTestBusy(false);
    }
  };

  const openRefundModal = async (o: {
    orderNo: string;
    totalAmountCents: number;
    refundedAmountCents: number;
  }) => {
    setRefundOrderTarget(o);
    const remainCents = Math.max(0, o.totalAmountCents - o.refundedAmountCents);
    setRefundAmountYuan((remainCents / 100).toFixed(2));
    setRefundReason('管理员后台核验退款');
    setRefundOutRequestNo('');
    try {
      const res = await api.adminGetOrderRefunds(o.orderNo);
      setRefundRecords(res.refunds);
    } catch {
      setRefundRecords([]);
    }
  };

  const handleSubmitRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refundOrderTarget) return;
    const cents = Math.round(Number(refundAmountYuan) * 100);
    if (!Number.isFinite(cents) || cents <= 0) {
      onNotice('error', '请输入大于 0 的有效退款金额');
      return;
    }
    setOrderActionBusy(refundOrderTarget.orderNo);
    try {
      const res = await api.adminRefundAlipayOrder(refundOrderTarget.orderNo, {
        refundAmountCents: cents,
        refundReason,
        outRequestNo: refundOutRequestNo.trim() || undefined,
      });
      onNotice('ok', res.message);
      setRefundRecords(res.order.refunds ?? []);
      setRefundOrderTarget({
        orderNo: res.order.orderNo,
        totalAmountCents: res.order.totalAmountCents,
        refundedAmountCents: res.order.refundedAmountCents,
      });
      await loadAll();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '发起支付宝退款失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleQueryRefund = async (orderNo: string, outRequestNo: string) => {
    setOrderActionBusy(outRequestNo);
    try {
      const res = await api.adminQueryAlipayRefund(orderNo, outRequestNo);
      onNotice('ok', res.message);
      setRefundRecords(res.order.refunds ?? []);
      await loadAll();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '查询支付宝退款状态失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const openReissueModal = (o: {
    orderNo: string;
    skuCode: string;
    productName: string;
    contactEmail: string;
    quantity: number;
  }) => {
    setReissueTarget(o);
    setReissueQty('1');
    setReissueReason('买家售后核验补发新库存');
    setReissueResendEmail(true);
    setReissuedResult(null);
    setReissueError(null);
    setCopiedReissueId(null);
  };

  const handleSubmitReissue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reissueTarget || reissueBusy) return;
    const qty = Math.floor(Number(reissueQty));
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      setReissueError('单次售后补发数量须为 1 ~ 20');
      return;
    }
    setReissueError(null);
    setReissueBusy(true);
    try {
      const res = await api.adminReissueOrderKeys(reissueTarget.orderNo, {
        quantity: qty,
        reason: reissueReason.trim() || '管理员后台售后补发',
        resendEmail: reissueResendEmail,
      });
      setReissuedResult(res.reissuedKeys);
      onNotice('ok', res.message);
      await loadAll();
      onCatalogMutated();
    } catch (err) {
      setReissueError(err instanceof ApiError ? err.message : '售后补发失败，请稍后重试');
    } finally {
      setReissueBusy(false);
    }
  };

  const copyReissueText = async (text: string, marker: number | 'all') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedReissueId(marker);
      setTimeout(() => setCopiedReissueId(null), 1500);
    } catch {
      // ignore clipboard restriction
    }
  };

  const exportUrl = api.getAdminOrdersExportUrl({
    status: orderStatusFilter,
    search: orderSearch,
    startDate,
    endDate,
  });

  const hasOrderFilters =
    Boolean(orderSearch) ||
    orderStatusFilter !== 'all' ||
    Boolean(startDate) ||
    Boolean(endDate);

  return (
    <div className="kv-page-flex">
      <div className="kv-segment-bar" role="tablist" aria-label="订单与用户台账子页面">
        <button
          type="button"
          role="tab"
          aria-selected={ordersSubTab === 'orders'}
          className={`kv-segment-btn ${ordersSubTab === 'orders' ? 'is-active' : ''}`}
          onClick={() => setOrdersSubTab('orders')}
        >
          <span>用户下单与订单明细台账</span>
          <span className="kv-segment-badge">{ordersData?.total ?? 0}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ordersSubTab === 'users'}
          className={`kv-segment-btn ${ordersSubTab === 'users' ? 'is-active' : ''}`}
          onClick={() => setOrdersSubTab('users')}
        >
          <span>注册用户台账</span>
          <span className="kv-segment-badge">{usersData.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ordersSubTab === 'email'}
          className={`kv-segment-btn ${ordersSubTab === 'email' ? 'is-active' : ''}`}
          onClick={() => setOrdersSubTab('email')}
        >
          {emailStatus && (
            <span
              className={`kv-led ${emailStatus.configured ? 'kv-led-ok' : 'kv-led-warn'}`}
              aria-hidden="true"
            />
          )}
          <span>邮件通知与管理员提醒（SMTP）</span>
        </button>
      </div>

      {ordersSubTab === 'email' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                className={`kv-led ${emailStatus?.configured ? 'kv-led-ok' : 'kv-led-warn'}`}
                aria-hidden="true"
              />
              <span className="kv-panel-title">邮件通知服务与管理员自动提醒（SMTP）</span>
            </div>
            <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
              {emailStatus
                ? emailStatus.configured
                  ? `${emailStatus.host}:${emailStatus.port} · ${emailStatus.fromEmail}`
                  : 'UNCONFIGURED'
                : 'LOADING'}
            </span>
          </div>
          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 20 }}
          >
            {/* 1. SMTP test */}
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
                paddingBottom: 18,
                borderBottom: '1px solid var(--kv-border-subtle)',
              }}
            >
              <div style={{ fontSize: 13, color: 'var(--kv-ink-secondary)', flex: '1 1 320px' }}>
                <div style={{ fontWeight: 600, color: 'var(--kv-ink)', marginBottom: 4 }}>
                  SMTP 发信服务状态（买家发卡凭证 &amp; 到货提醒 &amp; 管理员成交通知 / 售罄告警共用）
                </div>
                {!emailStatus
                  ? '正在读取 SMTP 邮件服务运行状态...'
                  : emailStatus.configured
                    ? 'SMTP 已就绪：买家支付并自动发货后会向买家发送卡密凭证邮件，同时向下方管理员邮箱发送新订单付款成功通知；任意在售商品售罄时自动发送补货提醒（失败自动重试）。'
                    : (emailStatus.missingMessage ??
                      '尚未配置 SMTP 参数。请在项目根目录 .env 中设置 SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASS 后重启后端。')}
              </div>
              <form onSubmit={(e) => void handleSendTestEmail(e)} className="kv-admin-toolbar">
                <input
                  type="email"
                  className="kv-input mono"
                  style={{ width: 220, height: 34 }}
                  placeholder="输入测试收件邮箱"
                  value={testEmailTo}
                  onChange={(e) => setTestEmailTo(e.target.value)}
                  disabled={!emailStatus?.configured || testEmailBusy}
                  required
                />
                <button
                  type="submit"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  disabled={!emailStatus?.configured || testEmailBusy}
                >
                  {testEmailBusy ? '发送中...' : '发送连通测试邮件'}
                </button>
              </form>
            </div>

            {/* 2. Manual Admin Restock Alert Email Configuration */}
            <div
              style={{
                padding: '16px 18px',
                borderRadius: 'var(--kv-radius-card)',
                border: '1px solid var(--kv-border-subtle)',
                background: 'var(--kv-surface-subtle)',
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    className={`kv-led ${
                      restockSettings?.enabled
                        ? emailStatus?.configured
                          ? 'kv-led-ok'
                          : 'kv-led-warn'
                        : 'kv-led-warn'
                    }`}
                    aria-hidden="true"
                  />
                  <span style={{ fontSize: 14.5, fontWeight: 600 }}>
                    管理员通知邮箱（新订单付款成功 &amp; 商品售罄补货共用）
                  </span>
                </div>
                <span
                  className={`kv-status-tag ${
                    restockSettings?.enabled
                      ? emailStatus?.configured
                        ? 'is-ok'
                        : 'is-warn'
                      : 'is-warn'
                  }`}
                >
                  {restockSettings?.enabled
                    ? emailStatus?.configured
                      ? '已启用管理员邮件通知'
                      : '邮箱已保存 · 待配置 SMTP'
                    : '未设置管理员邮箱'}
                </span>
              </div>

              <p style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)', lineHeight: 1.6 }}>
                以下管理员邮箱同时用于两类自动提醒：① <strong>用户下单付款成功</strong>
                后即时发送含订单号、买家信息、实付金额与剩余库存的成交通知；② 任意在售商品库存清零（可用余额变为{' '}
                <strong>0 张/个</strong>
                ）时发送售罄补货告警（同一售罄周期内每个商品仅发送一次，补货后自动重新开启监控）。支持填写单个邮箱或用英文逗号分隔的多个邮箱（最多 5 个）。
              </p>

              <form
                onSubmit={(e) => void handleSaveRestockEmail(e)}
                className="kv-admin-toolbar"
                style={{ alignItems: 'stretch' }}
              >
                <input
                  type="text"
                  className="kv-input mono"
                  style={{ flex: '1 1 300px', minWidth: 240, height: 36 }}
                  placeholder="例如 admin@example.com（多个邮箱用英文逗号分隔）"
                  aria-label="管理员通知邮箱"
                  value={restockEmailInput}
                  onChange={(e) => setRestockEmailInput(e.target.value)}
                  disabled={restockSaveBusy}
                />
                <button
                  type="submit"
                  className="kv-btn kv-btn-primary kv-btn-sm"
                  style={{ height: 36 }}
                  disabled={restockSaveBusy}
                >
                  {restockSaveBusy ? '保存中...' : '保存邮箱'}
                </button>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  style={{ height: 36 }}
                  disabled={
                    !emailStatus?.configured ||
                    restockTestBusy ||
                    (!restockEmailInput.trim() && !restockSettings?.enabled)
                  }
                  onClick={() => void handleSendRestockTestEmail()}
                >
                  {restockTestBusy ? '发送中...' : '发送测试提醒'}
                </button>
                {restockSettings?.enabled && (
                  <button
                    type="button"
                    className="kv-btn kv-btn-danger kv-btn-sm"
                    style={{ height: 36 }}
                    disabled={restockSaveBusy}
                    onClick={() => void handleClearRestockEmail()}
                  >
                    清空停用
                  </button>
                )}
              </form>

              <div className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                {restockSettings?.enabled ? (
                  <>
                    当前生效邮箱：
                    <strong style={{ color: 'var(--kv-ink)' }}>{restockSettings.recipientEmail}</strong>
                    {restockSettings.updatedAt && (
                      <>
                        {' '}
                        · 最近更新：{restockSettings.updatedBy || 'admin'} @{' '}
                        {formatTime(restockSettings.updatedAt)}
                      </>
                    )}
                  </>
                ) : (
                  '当前尚未配置管理员通知邮箱，请在上方输入邮箱并点击「保存邮箱」以开启新订单付款与商品售罄提醒。'
                )}
              </div>
            </div>

            {/* 3. Recent Admin Order Paid Notification History */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <span style={{ fontSize: 14, fontWeight: 600 }}>
                  最近新订单付款管理员通知记录（最近 {adminOrderAlerts.length} 条）
                </span>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  onClick={() => void loadRestockEmailSettings()}
                >
                  刷新记录
                </button>
              </div>

              <div
                style={{
                  border: '1px solid var(--kv-border-subtle)',
                  borderRadius: 'var(--kv-radius-control)',
                  overflowX: 'auto',
                }}
              >
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th>订单号 / 买家邮箱</th>
                      <th>商品 / 数量 / 实付</th>
                      <th>通知邮箱</th>
                      <th>邮件状态</th>
                      <th>触发时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {adminOrderAlerts.length === 0 ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                          暂无新订单付款管理员通知记录
                        </td>
                      </tr>
                    ) : (
                      adminOrderAlerts.map((item) => {
                        const em = emailNotificationStatusLabel(item.status);
                        return (
                          <tr key={item.id}>
                            <td>
                              <div className="mono" style={{ fontWeight: 500 }}>
                                {item.orderNo}
                              </div>
                              <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                                {item.buyerEmail}
                              </div>
                            </td>
                            <td>
                              <div>{item.productName}</div>
                              <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                                {item.skuCode} · ×{item.quantity} · {formatYuan(item.totalAmountCents)}
                                {item.eventType === 'order_paid_pending_fulfillment' ? '（待人工补发）' : ''}
                              </div>
                            </td>
                            <td className="mono" style={{ fontSize: 12 }}>
                              {item.recipientEmail || '（未设置）'}
                            </td>
                            <td>
                              <span
                                className={`kv-status-tag ${em.tone !== 'neutral' ? `is-${em.tone}` : ''}`}
                                title={
                                  item.sentAt
                                    ? `发送时间：${formatTime(item.sentAt)}`
                                    : (item.lastError ?? '')
                                }
                              >
                                <span
                                  className={`kv-led kv-led-${em.tone === 'neutral' ? 'accent' : em.tone}`}
                                />
                                <span>{em.text}</span>
                              </span>
                              {item.lastError && item.status !== 'sent' && (
                                <div style={{ fontSize: 11, color: 'var(--kv-ink-muted)', marginTop: 3 }}>
                                  {item.lastError}
                                </div>
                              )}
                            </td>
                            <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                              <div>{formatTime(item.createdAt)}</div>
                              {item.sentAt && (
                                <div style={{ fontSize: 11, color: 'var(--kv-led-ok)' }}>
                                  发: {formatTime(item.sentAt)}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* 4. Recent Product Stockout Alert History */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <span style={{ fontSize: 14, fontWeight: 600 }}>
                  最近商品售罄补货通知记录（最近 {restockAlerts.length} 条）
                </span>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  onClick={() => void loadRestockEmailSettings()}
                >
                  刷新记录
                </button>
              </div>

              <div
                style={{
                  border: '1px solid var(--kv-border-subtle)',
                  borderRadius: 'var(--kv-radius-control)',
                  overflowX: 'auto',
                }}
              >
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th>售罄商品 / SKU</th>
                      <th>触发来源 / 订单号</th>
                      <th>通知邮箱</th>
                      <th>邮件状态</th>
                      <th>库存周期</th>
                      <th>触发时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {restockAlerts.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                          暂无商品售罄补货告警记录
                        </td>
                      </tr>
                    ) : (
                      restockAlerts.map((item) => {
                        const em = emailNotificationStatusLabel(item.status);
                        const triggerText =
                          item.triggerReason === 'order_delivered'
                            ? '成交发货售罄'
                            : item.triggerReason === 'late_pay_stock_shortage'
                              ? '延迟支付缺货'
                              : item.triggerReason === 'card_keys_voided'
                                ? '后台作废归零'
                                : item.triggerReason === 'admin_reissue'
                                  ? '售后补发归零'
                                  : item.triggerReason;
                        return (
                          <tr key={item.id}>
                            <td>
                              <div style={{ fontWeight: 500 }}>{item.productName}</div>
                              <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                                {item.skuCode}
                              </div>
                            </td>
                            <td>
                              <div>{triggerText}</div>
                              {item.triggerOrderNo && (
                                <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                                  {item.triggerOrderNo}
                                </div>
                              )}
                            </td>
                            <td className="mono" style={{ fontSize: 12 }}>
                              {item.recipientEmail || '（未设置）'}
                            </td>
                            <td>
                              <span
                                className={`kv-status-tag ${em.tone !== 'neutral' ? `is-${em.tone}` : ''}`}
                                title={
                                  item.sentAt
                                    ? `发送时间：${formatTime(item.sentAt)}`
                                    : (item.lastError ?? '')
                                }
                              >
                                <span
                                  className={`kv-led kv-led-${em.tone === 'neutral' ? 'accent' : em.tone}`}
                                />
                                <span>{em.text}</span>
                              </span>
                              {item.lastError && item.status !== 'sent' && (
                                <div style={{ fontSize: 11, color: 'var(--kv-ink-muted)', marginTop: 3 }}>
                                  {item.lastError}
                                </div>
                              )}
                            </td>
                            <td>
                              <span className={`kv-status-tag ${item.activeCycle ? 'is-off' : 'is-ok'}`}>
                                <span className={`kv-led ${item.activeCycle ? 'kv-led-off' : 'kv-led-ok'}`} />
                                <span>{item.activeCycle ? '待补货' : '已补货恢复'}</span>
                              </span>
                            </td>
                            <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                              <div>{formatTime(item.createdAt)}</div>
                              {item.sentAt && (
                                <div style={{ fontSize: 11, color: 'var(--kv-led-ok)' }}>
                                  发: {formatTime(item.sentAt)}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      )}

      {ordersSubTab === 'orders' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">
              用户下单与订单明细台账（共 {ordersData?.total ?? 0} 笔）
            </span>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOrderPage(1);
                setOrderSearch(orderSearchInput.trim());
              }}
              className="kv-admin-toolbar"
            >
              <select
                className="kv-select"
                style={{ width: 138, height: 32 }}
                value={orderStatusFilter}
                onChange={(e) => {
                  setOrderStatusFilter(e.target.value);
                  setOrderPage(1);
                }}
              >
                <option value="all">全部状态</option>
                <option value="delivered">已发货</option>
                <option value="paid">已支付待发卡</option>
                <option value="pending_payment">待支付（锁库）</option>
                <option value="expired">已超时释放</option>
                <option value="cancelled">已取消</option>
                <option value="refunded">已退款</option>
              </select>
              <input
                type="date"
                className="kv-input mono"
                style={{ width: 136, height: 32 }}
                aria-label="起始日期"
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  setOrderPage(1);
                }}
              />
              <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>至</span>
              <input
                type="date"
                className="kv-input mono"
                style={{ width: 136, height: 32 }}
                aria-label="截止日期"
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  setOrderPage(1);
                }}
              />
              <input
                className="kv-input"
                style={{ width: 200, height: 32 }}
                placeholder="搜索订单号 / 邮箱 / 账号 / SKU"
                value={orderSearchInput}
                onChange={(e) => setOrderSearchInput(e.target.value)}
              />
              <button type="submit" className="kv-btn kv-btn-subtle kv-btn-sm">
                筛选
              </button>
              {hasOrderFilters && (
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  onClick={() => {
                    setOrderSearchInput('');
                    setOrderSearch('');
                    setOrderStatusFilter('all');
                    setStartDate('');
                    setEndDate('');
                    setOrderPage(1);
                  }}
                >
                  重置
                </button>
              )}
              <a
                href={exportUrl}
                className="kv-btn kv-btn-primary kv-btn-sm"
                style={{ textDecoration: 'none' }}
                title="按当前筛选条件导出 2-Sheet 财务对账 Excel（含汇总与订单明细）"
              >
                导出对账 Excel
              </a>
            </form>
          </div>

          <div className="kv-table-scroll">
            <table className="kv-table">
              <thead>
                <tr>
                  <th>订单号 / 支付流水</th>
                  <th>下单用户信息</th>
                  <th>商品规格</th>
                  <th className="kv-num-col">数量</th>
                  <th className="kv-num-col">实付总额</th>
                  <th>状态</th>
                  <th>已发卡密（脱敏）</th>
                  <th>下单 / 发货时间</th>
                  <th>订单与售后操作</th>
                </tr>
              </thead>
              <tbody>
                {!ordersData || ordersData.items.length === 0 ? (
                  <tr>
                    <td colSpan={9} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                      暂无符合条件的订单记录
                    </td>
                  </tr>
                ) : (
                  ordersData.items.map((o) => {
                    const st = orderStatusLabel(o.status);
                    return (
                      <tr key={o.id}>
                        <td>
                          <div className="mono" style={{ fontWeight: 500 }}>
                            {o.orderNo}
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--kv-ink-muted)' }}>
                            {o.paymentTradeNo ||
                              (o.paymentChannel === 'alipay' ? '支付宝 ALIPAY' : o.paymentChannel)}
                          </div>
                        </td>
                        <td>
                          <div>{o.buyerUsername}</div>
                          <div className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                            {o.contactEmail}
                          </div>
                          {o.emailNotification &&
                            (() => {
                              const em = emailNotificationStatusLabel(o.emailNotification.status);
                              return (
                                <div style={{ marginTop: 4 }}>
                                  <span
                                    className={`kv-status-tag ${em.tone !== 'neutral' ? `is-${em.tone}` : ''}`}
                                    style={{ fontSize: 11, padding: '2px 7px' }}
                                    title={
                                      o.emailNotification.sentAt
                                        ? `已发送：${formatTime(o.emailNotification.sentAt)}`
                                        : (o.emailNotification.lastError ?? '')
                                    }
                                  >
                                    <span
                                      className={`kv-led kv-led-${em.tone === 'neutral' ? 'accent' : em.tone}`}
                                    />
                                    <span>{em.text}</span>
                                  </span>
                                </div>
                              );
                            })()}
                          {o.clientIp && (
                            <div
                              className="mono"
                              style={{ fontSize: 11, color: 'var(--kv-ink-muted)', marginTop: 2 }}
                            >
                              IP: {o.clientIp}
                            </div>
                          )}
                        </td>
                        <td>
                          <div>{o.productName}</div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--kv-ink-muted)' }}>
                            {o.skuCode}
                          </div>
                        </td>
                        <td className="kv-num-col">{o.quantity}</td>
                        <td className="kv-num-col">
                          <div>{formatYuan(o.totalAmountCents)}</div>
                          {o.discountCents > 0 && (
                            <div style={{ fontSize: 11, color: 'var(--kv-led-ok)' }}>
                              已优 -{formatYuan(o.discountCents)}
                              {o.couponCode ? ` (${o.couponCode})` : ''}
                            </div>
                          )}
                          {o.refundedAmountCents > 0 && (
                            <div style={{ fontSize: 11, color: 'var(--kv-led-off)' }}>
                              已退 {formatYuan(o.refundedAmountCents)}
                            </div>
                          )}
                        </td>
                        <td>
                          <span
                            className={`kv-status-tag ${st.tone !== 'neutral' ? `is-${st.tone}` : ''}`}
                          >
                            <span
                              className={`kv-led kv-led-${st.tone === 'neutral' ? 'accent' : st.tone}`}
                            />
                            <span>{st.text}</span>
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {o.deliveredMasks || '—'}
                        </td>
                        <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                          <div>{formatTime(o.createdAt)}</div>
                          {o.deliveredAt && (
                            <div style={{ color: 'var(--kv-led-ok)' }}>
                              发: {formatTime(o.deliveredAt)}
                            </div>
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              disabled={orderActionBusy === o.orderNo}
                              onClick={() => void handleAdminQueryAlipay(o.orderNo)}
                            >
                              查单
                            </button>
                            {o.status === 'pending_payment' && (
                              <button
                                type="button"
                                className="kv-btn kv-btn-danger kv-btn-sm"
                                disabled={orderActionBusy === o.orderNo}
                                onClick={() => void handleAdminCloseAlipay(o.orderNo)}
                              >
                                关单
                              </button>
                            )}
                            {['delivered', 'paid'].includes(o.status) && (
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                onClick={() => openReissueModal(o)}
                              >
                                售后补发
                              </button>
                            )}
                            {['delivered', 'paid', 'refunded'].includes(o.status) && (
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                disabled={orderActionBusy === `email:${o.orderNo}`}
                                onClick={() => void handleAdminResendEmail(o.orderNo)}
                              >
                                {orderActionBusy === `email:${o.orderNo}` ? '发信中' : '重发邮件'}
                              </button>
                            )}
                            {['delivered', 'paid'].includes(o.status) &&
                              o.refundedAmountCents < o.totalAmountCents && (
                                <button
                                  type="button"
                                  className="kv-btn kv-btn-subtle kv-btn-sm"
                                  onClick={() => void openRefundModal(o)}
                                >
                                  退款
                                </button>
                              )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <PaginationBar
            total={ordersData?.total ?? 0}
            page={ordersData?.page ?? orderPage}
            pageSize={ordersData?.pageSize ?? orderPageSize}
            totalPages={ordersData?.totalPages ?? 1}
            pageSizeOptions={[10, 20, 50, 100]}
            itemLabel="笔订单"
            onPageChange={(next) => setOrderPage(next)}
            onPageSizeChange={(size) => {
              setOrderPageSize(size);
              setOrderPage(1);
            }}
          />
        </section>
      )}

      {ordersSubTab === 'users' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">注册用户台账（共 {usersData.length} 个账号）</span>
          </div>
          <div className="kv-table-scroll">
            <table className="kv-table">
              <thead>
                <tr>
                  <th>用户名</th>
                  <th>邮箱</th>
                  <th>角色</th>
                  <th className="kv-num-col">订单数</th>
                  <th className="kv-num-col">累计消费</th>
                  <th>最近登录</th>
                  <th>注册时间</th>
                </tr>
              </thead>
              <tbody>
                {usersData.map((u) => (
                  <tr key={u.id}>
                    <td className="mono">{u.username}</td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {u.email || '—'}
                    </td>
                    <td className="mono">{u.role.toUpperCase()}</td>
                    <td className="kv-num-col">{u.orderCount}</td>
                    <td className="kv-num-col">{formatYuan(u.totalSpentCents)}</td>
                    <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                      {formatTime(u.lastLoginAt)}
                    </td>
                    <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                      {formatTime(u.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* After-Sales Key Reissue Modal */}
      {reissueTarget && (
        <div
          className="kv-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="订单售后补发卡密"
          onClick={(e) => {
            if (e.target === e.currentTarget && !reissueBusy) setReissueTarget(null);
          }}
        >
          <div className="kv-modal" style={{ maxWidth: 540 }}>
            <div className="kv-panel-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="kv-led kv-led-accent" aria-hidden="true" />
                <span className="kv-panel-title">
                  售后一键补发 · <span className="mono">{reissueTarget.orderNo}</span>
                </span>
              </div>
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                disabled={reissueBusy}
                onClick={() => setReissueTarget(null)}
              >
                关闭
              </button>
            </div>
            <div className="kv-panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div
                style={{
                  border: '1px solid var(--kv-border-subtle)',
                  borderRadius: 'var(--kv-radius-control)',
                  padding: '10px 12px',
                  background: 'var(--kv-surface-subtle)',
                }}
              >
                <div className="kv-kv-row">
                  <span className="k">关联商品</span>
                  <span className="v">
                    {reissueTarget.productName}（<span className="mono">{reissueTarget.skuCode}</span>）
                  </span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">买家接收邮箱</span>
                  <span className="v mono">{reissueTarget.contactEmail}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">原购数量</span>
                  <span className="v mono">{reissueTarget.quantity}</span>
                </div>
              </div>

              {reissueError && (
                <div className="kv-alert kv-alert-error" role="alert">
                  {reissueError}
                </div>
              )}

              {reissuedResult ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="kv-alert kv-alert-ok">
                    已成功原子锁定并补发以下 {reissuedResult.length} 条新库存，关联至原订单，买家可在「订单管理 / 查单提取」立即查看。
                  </div>
                  <div className="kv-key-header">
                    <span className="kv-label">本次新补发卡密 / 成品号明文</span>
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle kv-btn-sm"
                      onClick={() =>
                        void copyReissueText(
                          reissuedResult.map((k) => k.keyCode).join('\n'),
                          'all'
                        )
                      }
                    >
                      {copiedReissueId === 'all' ? '已全部复制' : '全部复制'}
                    </button>
                  </div>
                  <div className="kv-key-box">
                    {reissuedResult.map((item) => (
                      <div key={item.cardKeyId} className="kv-key-row">
                        <span className="kv-key-code">{item.keyCode}</span>
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          onClick={() => void copyReissueText(item.keyCode, item.cardKeyId)}
                        >
                          {copiedReissueId === item.cardKeyId ? '已复制' : '复制'}
                        </button>
                      </div>
                    ))}
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="kv-btn kv-btn-primary"
                      onClick={() => setReissueTarget(null)}
                    >
                      完成关闭
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  onSubmit={(e) => void handleSubmitReissue(e)}
                  style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
                >
                  <div className="kv-form-grid-2">
                    <div className="kv-field">
                      <label className="kv-label" htmlFor="reissue-qty">
                        补发数量（1–20）
                      </label>
                      <input
                        id="reissue-qty"
                        className="kv-input mono"
                        type="number"
                        min={1}
                        max={20}
                        required
                        value={reissueQty}
                        onChange={(e) => setReissueQty(e.target.value)}
                      />
                    </div>
                    <div className="kv-field">
                      <label className="kv-label" htmlFor="reissue-reason">
                        售后补发备注（写入库存与审计）
                      </label>
                      <input
                        id="reissue-reason"
                        className="kv-input"
                        maxLength={200}
                        required
                        value={reissueReason}
                        onChange={(e) => setReissueReason(e.target.value)}
                      />
                    </div>
                  </div>

                  <label className="kv-checkbox-row">
                    <input
                      type="checkbox"
                      checked={reissueResendEmail}
                      onChange={(e) => setReissueResendEmail(e.target.checked)}
                    />
                    <span>补发成功后自动重发包含新卡密的发货邮件至买家邮箱</span>
                  </label>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle"
                      disabled={reissueBusy}
                      onClick={() => setReissueTarget(null)}
                    >
                      取消
                    </button>
                    <button type="submit" className="kv-btn kv-btn-primary" disabled={reissueBusy}>
                      {reissueBusy ? '正在原子补发...' : '确认从库存池售后补发'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Alipay Refund & Refund Query Modal */}
      {refundOrderTarget && (
        <div
          className="kv-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="支付宝退款与退款查询"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRefundOrderTarget(null);
          }}
        >
          <div className="kv-modal" style={{ maxWidth: 560 }}>
            <div className="kv-panel-head">
              <span className="kv-panel-title">
                支付宝退款管理 · <span className="mono">{refundOrderTarget.orderNo}</span>
              </span>
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                onClick={() => setRefundOrderTarget(null)}
              >
                关闭
              </button>
            </div>
            <div className="kv-panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div
                style={{
                  border: '1px solid var(--kv-border)',
                  padding: '10px 12px',
                  background: 'var(--kv-ground)',
                }}
              >
                <div className="kv-kv-row">
                  <span className="k">订单实付总额</span>
                  <span className="v mono">{formatYuan(refundOrderTarget.totalAmountCents)}</span>
                </div>
                <div className="kv-kv-row">
                  <span className="k">已确认累计退款</span>
                  <span className="v mono">{formatYuan(refundOrderTarget.refundedAmountCents)}</span>
                </div>
              </div>

              {refundOrderTarget.refundedAmountCents >= refundOrderTarget.totalAmountCents ? (
                <div className="kv-alert kv-alert-ok">该订单已全额退款成功，无需重复发起退款。</div>
              ) : (
                <form
                  onSubmit={(e) => void handleSubmitRefund(e)}
                  style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  <div className="kv-form-grid-2">
                    <div className="kv-field">
                      <label className="kv-label">退款金额（元）</label>
                      <input
                        className="kv-input mono"
                        type="number"
                        step="0.01"
                        min="0.01"
                        required
                        value={refundAmountYuan}
                        onChange={(e) => setRefundAmountYuan(e.target.value)}
                      />
                    </div>
                    <div className="kv-field">
                      <label className="kv-label">退款请求号（重试时填原号）</label>
                      <input
                        className="kv-input mono"
                        placeholder="留空自动生成新单号"
                        value={refundOutRequestNo}
                        onChange={(e) => setRefundOutRequestNo(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="kv-field">
                    <label className="kv-label">退款原因</label>
                    <input
                      className="kv-input"
                      value={refundReason}
                      onChange={(e) => setRefundReason(e.target.value)}
                    />
                  </div>
                  <button
                    type="submit"
                    className="kv-btn kv-btn-primary"
                    disabled={orderActionBusy === refundOrderTarget.orderNo}
                  >
                    {orderActionBusy === refundOrderTarget.orderNo
                      ? '正在请求支付宝退款...'
                      : '调用 alipay.trade.refund 发起退款'}
                  </button>
                </form>
              )}

              {refundRecords.length > 0 && (
                <div>
                  <div className="kv-label" style={{ marginBottom: 6 }}>
                    历史退款记录（点击可调用 alipay.trade.fastpay.refund.query 核验）
                  </div>
                  <div className="kv-table-wrap" style={{ border: '1px solid var(--kv-border)' }}>
                    <table className="kv-table">
                      <thead>
                        <tr>
                          <th>退款请求号</th>
                          <th className="kv-num-col">金额</th>
                          <th>状态</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {refundRecords.map((r) => (
                          <tr key={r.id}>
                            <td className="mono" style={{ fontSize: 12 }}>
                              {r.outRequestNo}
                            </td>
                            <td className="kv-num-col">{formatYuan(r.refundAmountCents)}</td>
                            <td className="mono" style={{ fontSize: 12 }}>
                              {r.status.toUpperCase()}
                              {r.fundChange ? ` (${r.fundChange})` : ''}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                disabled={orderActionBusy === r.outRequestNo}
                                onClick={() =>
                                  void handleQueryRefund(refundOrderTarget.orderNo, r.outRequestNo)
                                }
                              >
                                退款查询
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
