import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../api/client';
import { formatYuan } from '../../utils/format';

interface OverviewTabProps {
  refreshSignal: number;
  onNotice: (type: 'ok' | 'error', text: string) => void;
}

export function OverviewTab({ refreshSignal, onNotice }: OverviewTabProps) {
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof api.getAdminOverview>> | null>(
    null
  );
  const [drillRunning, setDrillRunning] = useState(false);

  const loadOverview = useCallback(async () => {
    try {
      const res = await api.getAdminOverview();
      setOverview(res);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '加载总览数据失败');
    }
  }, [onNotice]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, refreshSignal]);

  const handleRunCacheDrill = async () => {
    setDrillRunning(true);
    try {
      const res = await api.runCacheDrill();
      onNotice(
        'ok',
        `演练完成：布隆过滤器零回源拦截 ${res.drill.penetrationBlockedDelta} 次穿透探测，SingleFlight 合并 ${res.drill.singleFlightCoalescedDelta} 次并发击穿请求，共节省 ${res.drill.dbQueriesSavedDelta} 次 MySQL 查询。`
      );
      await loadOverview();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '缓存防线演练失败');
    } finally {
      setDrillRunning(false);
    }
  };

  const handleRebuildBloom = async () => {
    try {
      const res = await api.rebuildBloomFilter();
      onNotice(
        'ok',
        `布隆过滤器重建完成：已加载 ${res.warmed.products} 个商品与 ${res.warmed.orders} 笔订单指纹。`
      );
      await loadOverview();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '重建布隆过滤器失败');
    }
  };

  if (!overview) {
    return (
      <div className="kv-panel">
        <div className="kv-panel-body" style={{ color: 'var(--kv-ink-muted)' }}>
          正在加载总览与缓存防线数据...
        </div>
      </div>
    );
  }

  return (
    <div className="kv-page-flex">
      <section className="kv-kpi-grid">
        <div className="kv-kpi-cell">
          <span className="kv-metric-label">累计成交金额</span>
          <span className="kv-metric-value" style={{ fontSize: 28 }}>
            {formatYuan(overview.orders.totalRevenueCents)}
          </span>
          <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
            今日成交 {formatYuan(overview.orders.todayRevenueCents)}
          </span>
        </div>
        <div className="kv-kpi-cell">
          <span className="kv-metric-label">已自动发货订单</span>
          <span className="kv-metric-value" style={{ fontSize: 28 }}>
            {overview.orders.delivered}
            <span className="kv-metric-unit">/ {overview.orders.total} 笔</span>
          </span>
          <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
            待支付锁库中 {overview.orders.pending} 笔
          </span>
        </div>
        <div className="kv-kpi-cell">
          <span className="kv-metric-label">全站可售卡密余额</span>
          <span className="kv-metric-value" style={{ fontSize: 28 }}>
            {overview.inventory.availableKeys}
            <span className="kv-metric-unit">张</span>
          </span>
          <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
            已售 {overview.inventory.soldKeys} · 预占 {overview.inventory.lockedKeys} · 售罄规格{' '}
            {overview.inventory.outOfStockSkus}
          </span>
        </div>
        <div className="kv-kpi-cell">
          <span className="kv-metric-label">实时连接与用户</span>
          <span className="kv-metric-value" style={{ fontSize: 28 }}>
            {overview.realtime.sseClients}
            <span className="kv-metric-unit">SSE 在线</span>
          </span>
          <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
            注册买家 {overview.users.registeredUsers} 人
          </span>
        </div>
      </section>

      <section className="kv-panel kv-scroll-panel">
        <div className="kv-panel-head">
          <div>
            <span className="kv-panel-title">缓存穿透 / 缓存击穿 / 缓存雪崩实时防线监控</span>
            <span
              className="mono"
              style={{ marginLeft: 12, fontSize: 12, color: 'var(--kv-ink-muted)' }}
            >
              MODE: {overview.cacheMetrics.mode.toUpperCase()}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm"
              onClick={() => void handleRebuildBloom()}
            >
              重建布隆过滤器
            </button>
            <button
              type="button"
              className="kv-btn kv-btn-primary kv-btn-sm"
              disabled={drillRunning}
              onClick={() => void handleRunCacheDrill()}
            >
              {drillRunning ? '演练执行中...' : '执行防穿透 / 防击穿实时演练'}
            </button>
          </div>
        </div>

        <div className="kv-table-scroll">
          <table className="kv-table">
            <thead>
              <tr>
                <th>防线指标</th>
                <th>作用机制</th>
                <th className="kv-num-col">实时计数</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>布隆过滤器拦截（防缓存穿透）</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  位图容量 {overview.cacheMetrics.bloomFilterSizeBits.toLocaleString()} bits · 已登记{' '}
                  {overview.cacheMetrics.bloomFilterItems} 个合法 Key；非法探测零回源直接拦截
                </td>
                <td className="kv-num-col">{overview.cacheMetrics.bloomRejectedPenetrations}</td>
              </tr>
              <tr>
                <td>空值短缓存拦截（防穿透兜底）</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  针对布隆误判或刚删除的 Key 写入 __KV_NULL__ 短随机 TTL 占位
                </td>
                <td className="kv-num-col">{overview.cacheMetrics.nullCacheBlockedPenetrations}</td>
              </tr>
              <tr>
                <td>SingleFlight + 互斥锁合并（防缓存击穿）</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  热点 Key 过期瞬间并发 miss 合并为单次回源重建，防止击穿 MySQL
                </td>
                <td className="kv-num-col">
                  {overview.cacheMetrics.singleFlightCoalescedBreakdown}
                </td>
              </tr>
              <tr>
                <td>逻辑过期后台续期（热点零停顿）</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  前台商品总表采用 Stale-While-Revalidate，单协程异步刷新不阻塞买家
                </td>
                <td className="kv-num-col">
                  {overview.cacheMetrics.logicalExpireBackgroundRefreshes}
                </td>
              </tr>
              <tr>
                <td>滑动窗口限流拦截（防恶意高频请求）</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  按 IP 与接口分级限流（登录 / 下单 / 查单 / 浏览）
                </td>
                <td className="kv-num-col">{overview.cacheMetrics.rateLimitedRequests}</td>
              </tr>
              <tr>
                <td>缓存命中 / 累计拦截节省 MySQL 查询</td>
                <td style={{ color: 'var(--kv-ink-secondary)' }}>
                  随机 0–20% TTL 抖动防止缓存雪崩
                </td>
                <td className="kv-num-col">
                  {overview.cacheMetrics.cacheHits} 命中 / 节省 {overview.cacheMetrics.dbQueriesSaved} 次
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
