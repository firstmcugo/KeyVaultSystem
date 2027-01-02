import { useCallback, useEffect, useState } from 'react';
import type { AuthUser, SiteConfigDTO } from '../../../shared/types';
import { OverviewTab } from './admin/OverviewTab';
import { OrdersTab, type OrdersSubTab } from './admin/OrdersTab';
import { InventoryTab } from './admin/InventoryTab';
import { MarketingTab } from './admin/MarketingTab';
import { ExcelTab } from './admin/ExcelTab';
import { AuditTab } from './admin/AuditTab';

type AdminTab = 'overview' | 'orders' | 'inventory' | 'marketing' | 'excel' | 'audit';

interface AdminDashboardProps {
  admin: AuthUser;
  onCatalogMutated: () => void;
  onSiteConfigMutated?: (config: SiteConfigDTO) => void;
}

export function AdminDashboard({
  admin,
  onCatalogMutated,
  onSiteConfigMutated,
}: AdminDashboardProps) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [ordersInitialSubTab, setOrdersInitialSubTab] = useState<OrdersSubTab | undefined>(
    undefined
  );
  const [banner, setBanner] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const showNotice = useCallback((type: 'ok' | 'error', text: string) => {
    setBanner({ type, text });
  }, []);

  const clearNotice = useCallback(() => {
    setBanner(null);
  }, []);

  useEffect(() => {
    setBanner(null);
  }, [tab]);

  const handleOpenEmailSettings = useCallback(() => {
    setOrdersInitialSubTab('email');
    setTab('orders');
  }, []);

  return (
    <div className="kv-page-flex">
      <div
        className="kv-pin"
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 16,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 500 }}>后台运营与库存管理系统</h1>
          <p style={{ fontSize: 13, color: 'var(--kv-ink-secondary)', marginTop: 4 }}>
            当前登录：
            {admin.username.toLowerCase() === 'admin' ? (
              '账号'
            ) : (
              <span className="mono">{admin.username}</span>
            )}{' '}
            · 所有敏感操作写入 MySQL 审计表
          </p>
        </div>
        <button
          type="button"
          className="kv-btn kv-btn-subtle kv-btn-sm"
          onClick={() => setRefreshSignal((s) => s + 1)}
        >
          刷新当前视图
        </button>
      </div>

      <nav className="kv-subnav" aria-label="后台模块导航">
        {[
          { id: 'overview', label: '总览与缓存防线' },
          { id: 'orders', label: '订单与用户台账' },
          { id: 'inventory', label: '商品与卡密配置' },
          { id: 'marketing', label: '站点与营销中心' },
          { id: 'excel', label: 'Excel 批量上传中心' },
          { id: 'audit', label: '安全审计日志' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            className={`kv-subnav-btn ${tab === item.id ? 'is-active' : ''}`}
            onClick={() => {
              if (item.id === 'orders') setOrdersInitialSubTab(undefined);
              setTab(item.id as AdminTab);
            }}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {banner && (
        <div
          className={`kv-pin kv-alert ${banner.type === 'ok' ? 'kv-alert-ok' : 'kv-alert-error'}`}
        >
          {banner.text}
        </div>
      )}

      {tab === 'overview' && <OverviewTab refreshSignal={refreshSignal} onNotice={showNotice} />}

      {tab === 'orders' && (
        <OrdersTab
          refreshSignal={refreshSignal}
          initialSubTab={ordersInitialSubTab}
          onNotice={showNotice}
          onCatalogMutated={onCatalogMutated}
        />
      )}

      {tab === 'inventory' && (
        <InventoryTab
          refreshSignal={refreshSignal}
          onNotice={showNotice}
          onCatalogMutated={onCatalogMutated}
          onOpenEmailSettings={handleOpenEmailSettings}
        />
      )}

      {tab === 'marketing' && (
        <MarketingTab
          refreshSignal={refreshSignal}
          onNotice={showNotice}
          onSiteConfigMutated={onSiteConfigMutated}
        />
      )}

      {tab === 'excel' && (
        <ExcelTab
          refreshSignal={refreshSignal}
          onNotice={showNotice}
          onClearNotice={clearNotice}
          onCatalogMutated={onCatalogMutated}
        />
      )}

      {tab === 'audit' && <AuditTab refreshSignal={refreshSignal} onNotice={showNotice} />}
    </div>
  );
}
