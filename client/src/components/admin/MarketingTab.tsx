import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CouponAdminDTO,
  CouponDiscountType,
  ProductDTO,
  RestockSubscriptionAdminDTO,
  SiteConfigDTO,
} from '../../../../shared/types';
import { api, ApiError } from '../../api/client';
import { formatTime, formatYuan } from '../../utils/format';

type MarketingSubTab = 'site_config' | 'coupons' | 'restock_subs';

interface MarketingTabProps {
  refreshSignal: number;
  onNotice: (type: 'ok' | 'error', text: string) => void;
  onSiteConfigMutated?: (config: SiteConfigDTO) => void;
}

export function MarketingTab({
  refreshSignal,
  onNotice,
  onSiteConfigMutated,
}: MarketingTabProps) {
  const [subTab, setSubTab] = useState<MarketingSubTab>('site_config');

  // Site Config state
  const [siteConfig, setSiteConfig] = useState<SiteConfigDTO | null>(null);
  const [noticeEnabled, setNoticeEnabled] = useState(true);
  const [noticeTitle, setNoticeTitle] = useState('');
  const [noticeItemsText, setNoticeItemsText] = useState('');
  const [supportLabel, setSupportLabel] = useState('');
  const [supportUrl, setSupportUrl] = useState('');
  const [cardKeyUsageUrl, setCardKeyUsageUrl] = useState('');
  const [sheerIdVideoUrl, setSheerIdVideoUrl] = useState('');
  const [allowGuestCheckout, setAllowGuestCheckout] = useState(true);
  const [maxPendingUser, setMaxPendingUser] = useState('2');
  const [maxPendingIp, setMaxPendingIp] = useState('3');
  const [savingSite, setSavingSite] = useState(false);

  // Coupons state
  const [coupons, setCoupons] = useState<CouponAdminDTO[]>([]);
  const [products, setProducts] = useState<ProductDTO[]>([]);
  const [couponCode, setCouponCode] = useState('');
  const [couponName, setCouponName] = useState('');
  const [couponType, setCouponType] = useState<CouponDiscountType>('fixed');
  const [couponValueInput, setCouponValueInput] = useState('5.00');
  const [couponMinOrderYuan, setCouponMinOrderYuan] = useState('0');
  const [couponMaxUses, setCouponMaxUses] = useState('100');
  const [couponProductId, setCouponProductId] = useState('');
  const [couponExpiresAt, setCouponExpiresAt] = useState('');
  const [couponBusy, setCouponBusy] = useState(false);

  // Restock subscriptions state
  const [subscriptions, setSubscriptions] = useState<RestockSubscriptionAdminDTO[]>([]);
  const [subStatusFilter, setSubStatusFilter] = useState<'all' | 'pending' | 'notified'>('all');

  const hydrateSiteForm = (cfg: SiteConfigDTO) => {
    setSiteConfig(cfg);
    setNoticeEnabled(cfg.siteNoticeEnabled);
    setNoticeTitle(cfg.siteNoticeTitle);
    setNoticeItemsText(cfg.siteNoticeItems.join('\n'));
    setSupportLabel(cfg.supportLabel);
    setSupportUrl(cfg.supportUrl);
    setCardKeyUsageUrl(cfg.cardKeyUsageUrl);
    setSheerIdVideoUrl(cfg.sheerIdVideoUrl);
    setAllowGuestCheckout(cfg.allowGuestCheckout);
    setMaxPendingUser(String(cfg.maxPendingOrdersPerUser));
    setMaxPendingIp(String(cfg.maxPendingOrdersPerIp));
  };

  const loadAll = useCallback(async () => {
    try {
      const [cfgRes, couponRes, prodRes, subRes] = await Promise.all([
        api.getAdminSiteConfig(),
        api.getAdminCoupons(),
        api.getAdminProducts(),
        api.getAdminRestockSubscriptions(),
      ]);
      hydrateSiteForm(cfgRes.config);
      setCoupons(couponRes.coupons);
      setProducts(prodRes.products);
      setSubscriptions(subRes.subscriptions);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '加载站点配置与营销数据失败');
    }
  }, [onNotice]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshSignal]);

  const handleSaveSiteConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingSite) return;
    const items = noticeItemsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (noticeEnabled && items.length === 0) {
      onNotice('error', '开启进站须知弹窗时，请至少保留一条公告说明');
      return;
    }

    setSavingSite(true);
    try {
      const res = await api.updateAdminSiteConfig({
        siteNoticeEnabled: noticeEnabled,
        siteNoticeTitle: noticeTitle.trim(),
        siteNoticeItems: items,
        supportLabel: supportLabel.trim(),
        supportUrl: supportUrl.trim(),
        cardKeyUsageUrl: cardKeyUsageUrl.trim(),
        sheerIdVideoUrl: sheerIdVideoUrl.trim(),
        allowGuestCheckout,
        maxPendingOrdersPerUser: Math.max(1, Math.min(10, Math.floor(Number(maxPendingUser) || 2))),
        maxPendingOrdersPerIp: Math.max(1, Math.min(20, Math.floor(Number(maxPendingIp) || 3))),
      });
      hydrateSiteForm(res.config);
      onSiteConfigMutated?.(res.config);
      onNotice('ok', res.message);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '保存站点配置失败');
    } finally {
      setSavingSite(false);
    }
  };

  const handleCreateCoupon = async (e: React.FormEvent) => {
    e.preventDefault();
    if (couponBusy) return;

    const code = couponCode.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
      onNotice('error', '优惠码须为 3–40 位大写字母、数字、短横线或下划线');
      return;
    }

    let discountValue = 0;
    if (couponType === 'fixed') {
      discountValue = Math.round(Number(couponValueInput) * 100);
      if (!Number.isFinite(discountValue) || discountValue < 1) {
        onNotice('error', '固定立减金额须大于等于 0.01 元');
        return;
      }
    } else {
      discountValue = Math.floor(Number(couponValueInput));
      if (!Number.isInteger(discountValue) || discountValue < 1 || discountValue > 99) {
        onNotice('error', '折扣比例须为 1–99 的整数（如 90 表示 9 折，85 表示 85 折）');
        return;
      }
    }

    const minOrderCents = Math.max(0, Math.round((Number(couponMinOrderYuan) || 0) * 100));
    const maxUses = Math.max(0, Math.floor(Number(couponMaxUses) || 0));

    setCouponBusy(true);
    try {
      const res = await api.createAdminCoupon({
        code,
        name: couponName.trim() || code,
        discountType: couponType,
        discountValue,
        minOrderCents,
        maxUses,
        productId: couponProductId ? Number(couponProductId) : null,
        status: 'active',
        expiresAt: couponExpiresAt.trim() ? new Date(couponExpiresAt).toISOString() : null,
      });
      setCoupons((prev) => [res.coupon, ...prev]);
      setCouponCode('');
      setCouponName('');
      onNotice('ok', `优惠码 ${res.coupon.code} 已创建并立即生效`);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '创建优惠码失败');
    } finally {
      setCouponBusy(false);
    }
  };

  const handleToggleCoupon = async (coupon: CouponAdminDTO) => {
    const nextStatus = coupon.status === 'active' ? 'inactive' : 'active';
    try {
      const res = await api.toggleAdminCouponStatus(coupon.id, nextStatus);
      setCoupons((prev) => prev.map((c) => (c.id === coupon.id ? res.coupon : c)));
      onNotice(
        'ok',
        `优惠码 ${coupon.code} 已切换为「${nextStatus === 'active' ? '启用' : '停用'}」`
      );
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '切换优惠码状态失败');
    }
  };

  const handleDeleteCoupon = async (coupon: CouponAdminDTO) => {
    if (!window.confirm(`确定要永久删除优惠码 ${coupon.code} 吗？`)) return;
    try {
      await api.deleteAdminCoupon(coupon.id);
      setCoupons((prev) => prev.filter((c) => c.id !== coupon.id));
      onNotice('ok', `优惠码 ${coupon.code} 已删除`);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '删除优惠码失败');
    }
  };

  const pendingSubCount = useMemo(
    () => subscriptions.filter((s) => s.status === 'pending').length,
    [subscriptions]
  );

  const filteredSubs = useMemo(() => {
    if (subStatusFilter === 'all') return subscriptions;
    return subscriptions.filter((s) => s.status === subStatusFilter);
  }, [subscriptions, subStatusFilter]);

  return (
    <div className="kv-page-flex">
      <div className="kv-segment-bar" role="tablist" aria-label="站点配置与营销管理子页面">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'site_config'}
          className={`kv-segment-btn ${subTab === 'site_config' ? 'is-active' : ''}`}
          onClick={() => setSubTab('site_config')}
        >
          <span>站点公告与风控参数</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'coupons'}
          className={`kv-segment-btn ${subTab === 'coupons' ? 'is-active' : ''}`}
          onClick={() => setSubTab('coupons')}
        >
          <span>优惠码管理</span>
          <span className="kv-segment-badge">{coupons.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'restock_subs'}
          className={`kv-segment-btn ${subTab === 'restock_subs' ? 'is-active' : ''}`}
          onClick={() => setSubTab('restock_subs')}
        >
          <span>买家到货提醒订阅</span>
          <span className="kv-segment-badge">{pendingSubCount} 待通知</span>
        </button>
      </div>

      {/* SUB-TAB 1: DYNAMIC SITE CONFIG */}
      {subTab === 'site_config' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">全站动态配置（保存后无需改代码或重新构建，实时生效）</span>
            {siteConfig?.updatedAt && (
              <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                更新：{siteConfig.updatedBy || 'admin'} @ {formatTime(siteConfig.updatedAt)}
              </span>
            )}
          </div>
          <form
            onSubmit={(e) => void handleSaveSiteConfig(e)}
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
          >
            <div className="kv-admin-card">
              <div className="kv-admin-card-title">1. 进站须知弹窗</div>
              <label className="kv-checkbox-row">
                <input
                  type="checkbox"
                  checked={noticeEnabled}
                  onChange={(e) => setNoticeEnabled(e.target.checked)}
                />
                <span>开启进站高斯模糊须知弹窗（关闭后买家进入首页不弹窗）</span>
              </label>

              <div className="kv-field">
                <label className="kv-label" htmlFor="cfg-notice-title">
                  弹窗标题
                </label>
                <input
                  id="cfg-notice-title"
                  className="kv-input"
                  maxLength={80}
                  required
                  value={noticeTitle}
                  onChange={(e) => setNoticeTitle(e.target.value)}
                />
              </div>

              <div className="kv-field">
                <label className="kv-label" htmlFor="cfg-notice-items">
                  弹窗公告内容（每行一条，最多 10 条）
                </label>
                <textarea
                  id="cfg-notice-items"
                  className="kv-textarea"
                  rows={4}
                  value={noticeItemsText}
                  onChange={(e) => setNoticeItemsText(e.target.value)}
                />
              </div>
            </div>

            <div className="kv-admin-card">
              <div className="kv-admin-card-title">2. 售后渠道、认证地址与教程视频</div>
              <div className="kv-form-grid-2">
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-support-label">
                    主页售后按钮标题
                  </label>
                  <input
                    id="cfg-support-label"
                    className="kv-input"
                    maxLength={60}
                    required
                    value={supportLabel}
                    onChange={(e) => setSupportLabel(e.target.value)}
                  />
                </div>
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-support-url">
                    售后群组 / 客服链接（https://）
                  </label>
                  <input
                    id="cfg-support-url"
                    className="kv-input mono"
                    maxLength={500}
                    required
                    value={supportUrl}
                    onChange={(e) => setSupportUrl(e.target.value)}
                  />
                </div>
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-usage-url">
                    卡密认证 / 使用网址（同步生效于订单页与买家发货邮件）
                  </label>
                  <input
                    id="cfg-usage-url"
                    className="kv-input mono"
                    maxLength={500}
                    required
                    value={cardKeyUsageUrl}
                    onChange={(e) => setCardKeyUsageUrl(e.target.value)}
                  />
                </div>
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-video-url">
                    获取学生 sheerID 视频地址（站内相对路径或 https://）
                  </label>
                  <input
                    id="cfg-video-url"
                    className="kv-input mono"
                    maxLength={500}
                    required
                    value={sheerIdVideoUrl}
                    onChange={(e) => setSheerIdVideoUrl(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="kv-admin-card">
              <div className="kv-admin-card-title">3. 下单转化与防恶意囤货锁库风控</div>
              <label className="kv-checkbox-row">
                <input
                  type="checkbox"
                  checked={allowGuestCheckout}
                  onChange={(e) => setAllowGuestCheckout(e.target.checked)}
                />
                <span>
                  允许未登录游客快捷下单（填写邮箱 + 提取密码即可直接拉起支付宝付款，关闭则强制登录购买）
                </span>
              </label>

              <div className="kv-form-grid-2">
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-max-user">
                    单账号同时最多未支付订单数（1–10）
                  </label>
                  <input
                    id="cfg-max-user"
                    className="kv-input mono"
                    type="number"
                    min={1}
                    max={10}
                    required
                    value={maxPendingUser}
                    onChange={(e) => setMaxPendingUser(e.target.value)}
                  />
                </div>
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cfg-max-ip">
                    单 IP 同时最多未支付订单数（1–20）
                  </label>
                  <input
                    id="cfg-max-ip"
                    className="kv-input mono"
                    type="number"
                    min={1}
                    max={20}
                    required
                    value={maxPendingIp}
                    onChange={(e) => setMaxPendingIp(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button
                type="submit"
                className="kv-btn kv-btn-primary"
                disabled={savingSite}
              >
                {savingSite ? '正在保存配置...' : '保存站点配置并立即生效'}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* SUB-TAB 2: COUPONS */}
      {subTab === 'coupons' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">优惠码与促销活动管理（共 {coupons.length} 个）</span>
          </div>

          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
          >
            <form onSubmit={(e) => void handleCreateCoupon(e)} className="kv-admin-card">
              <div className="kv-admin-card-title">新建优惠码</div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
                  gap: 12,
                }}
              >
                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-code">
                    优惠码（自动转大写）
                  </label>
                  <input
                    id="cpn-code"
                    className="kv-input mono"
                    required
                    placeholder="如 VIP88 / WELCOME10"
                    maxLength={40}
                    value={couponCode}
                    onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-name">
                    活动名称
                  </label>
                  <input
                    id="cpn-name"
                    className="kv-input"
                    required
                    placeholder="如 新客立减 5 元"
                    maxLength={100}
                    value={couponName}
                    onChange={(e) => setCouponName(e.target.value)}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-type">
                    优惠类型
                  </label>
                  <select
                    id="cpn-type"
                    className="kv-select"
                    value={couponType}
                    onChange={(e) => {
                      const next = e.target.value as CouponDiscountType;
                      setCouponType(next);
                      setCouponValueInput(next === 'fixed' ? '5.00' : '90');
                    }}
                  >
                    <option value="fixed">固定立减（元）</option>
                    <option value="percent">百分比折扣（如 90 = 9折）</option>
                  </select>
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-val">
                    {couponType === 'fixed' ? '立减金额（元）' : '实付比例（1–99，85=8.5折）'}
                  </label>
                  <input
                    id="cpn-val"
                    className="kv-input mono"
                    type="number"
                    step={couponType === 'fixed' ? '0.01' : '1'}
                    min={couponType === 'fixed' ? '0.01' : '1'}
                    max={couponType === 'fixed' ? '10000' : '99'}
                    required
                    value={couponValueInput}
                    onChange={(e) => setCouponValueInput(e.target.value)}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-min">
                    最低消费门槛（元，0=无门槛）
                  </label>
                  <input
                    id="cpn-min"
                    className="kv-input mono"
                    type="number"
                    step="0.01"
                    min="0"
                    value={couponMinOrderYuan}
                    onChange={(e) => setCouponMinOrderYuan(e.target.value)}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-max">
                    总使用次数上限（0=不限）
                  </label>
                  <input
                    id="cpn-max"
                    className="kv-input mono"
                    type="number"
                    min="0"
                    value={couponMaxUses}
                    onChange={(e) => setCouponMaxUses(e.target.value)}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-sku">
                    适用商品范围
                  </label>
                  <select
                    id="cpn-sku"
                    className="kv-select"
                    value={couponProductId}
                    onChange={(e) => setCouponProductId(e.target.value)}
                  >
                    <option value="">全站所有商品通用</option>
                    {products.map((p) => (
                      <option key={p.id} value={String(p.id)}>
                        仅限 {p.skuCode} — {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="cpn-exp">
                    到期时间（留空长期有效）
                  </label>
                  <input
                    id="cpn-exp"
                    className="kv-input mono"
                    type="datetime-local"
                    value={couponExpiresAt}
                    onChange={(e) => setCouponExpiresAt(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="submit" className="kv-btn kv-btn-primary kv-btn-sm" disabled={couponBusy}>
                  {couponBusy ? '正在创建...' : '创建优惠码'}
                </button>
              </div>
            </form>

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
                    <th>优惠码 / 名称</th>
                    <th>优惠力度</th>
                    <th>使用门槛</th>
                    <th>适用范围</th>
                    <th className="kv-num-col">已用 / 上限</th>
                    <th>有效期</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {coupons.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                        暂无优惠码，请在上方创建
                      </td>
                    </tr>
                  ) : (
                    coupons.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <div className="mono" style={{ fontWeight: 600 }}>
                            {c.code}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>{c.name}</div>
                        </td>
                        <td className="mono" style={{ fontWeight: 600, color: 'var(--kv-accent)' }}>
                          {c.discountType === 'fixed'
                            ? `立减 ${formatYuan(c.discountValue)}`
                            : `${(c.discountValue / 10).toFixed(c.discountValue % 10 === 0 ? 0 : 1)} 折`}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {c.minOrderCents > 0 ? `满 ${formatYuan(c.minOrderCents)}` : '无门槛'}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {c.productSkuCode ? (
                            <span className="mono">{c.productSkuCode}</span>
                          ) : (
                            '全站通用'
                          )}
                        </td>
                        <td className="kv-num-col">
                          {c.usedCount} / {c.maxUses > 0 ? c.maxUses : '∞'}
                        </td>
                        <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                          {c.expiresAt ? formatTime(c.expiresAt) : '长期有效'}
                        </td>
                        <td>
                          <span className={`kv-status-tag ${c.status === 'active' ? 'is-ok' : 'is-off'}`}>
                            <span
                              className={`kv-led ${c.status === 'active' ? 'kv-led-ok' : 'kv-led-off'}`}
                            />
                            <span>{c.status === 'active' ? '启用中' : '已停用'}</span>
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() => void handleToggleCoupon(c)}
                            >
                              {c.status === 'active' ? '停用' : '启用'}
                            </button>
                            <button
                              type="button"
                              className="kv-btn kv-btn-danger kv-btn-sm"
                              onClick={() => void handleDeleteCoupon(c)}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* SUB-TAB 3: RESTOCK SUBSCRIPTIONS */}
      {subTab === 'restock_subs' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">
              售罄商品买家到货提醒订阅（待通知 {pendingSubCount} 条 / 总计 {subscriptions.length} 条）
            </span>
            <div className="kv-admin-toolbar">
              <select
                className="kv-select"
                style={{ width: 140, height: 32 }}
                value={subStatusFilter}
                onChange={(e) =>
                  setSubStatusFilter(e.target.value as 'all' | 'pending' | 'notified')
                }
              >
                <option value="all">全部状态</option>
                <option value="pending">等待补货通知</option>
                <option value="notified">已自动发信</option>
              </select>
            </div>
          </div>
          <div className="kv-table-scroll">
            <table className="kv-table">
              <thead>
                <tr>
                  <th>订阅商品 / SKU</th>
                  <th>买家通知邮箱</th>
                  <th>通知状态</th>
                  <th>登记时间</th>
                  <th>发信时间</th>
                </tr>
              </thead>
              <tbody>
                {filteredSubs.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                      暂无买家到货提醒订阅记录（当在售商品售罄时，前台下单区会自动出现到货提醒登记入口）
                    </td>
                  </tr>
                ) : (
                  filteredSubs.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <div style={{ fontWeight: 500 }}>{s.productName}</div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                          {s.skuCode}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: 12.5 }}>
                        {s.email}
                      </td>
                      <td>
                        <span
                          className={`kv-status-tag ${s.status === 'notified' ? 'is-ok' : 'is-warn'}`}
                        >
                          <span
                            className={`kv-led ${s.status === 'notified' ? 'kv-led-ok' : 'kv-led-warn'}`}
                          />
                          <span>{s.status === 'notified' ? '已自动通知' : '待补货自动发信'}</span>
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                        {formatTime(s.createdAt)}
                      </td>
                      <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                        {s.notifiedAt ? formatTime(s.notifiedAt) : '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
