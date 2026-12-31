import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AuthUser,
  CardKeyAdminDTO,
  EmailRuntimeStatusDTO,
  ExcelImportReport,
  OrderRefundDTO,
  ProductDTO,
  ProductStatus,
} from '../../../shared/types';
import { api, ApiError } from '../api/client';
import {
  cardKeyStatusLabel,
  emailNotificationStatusLabel,
  formatTime,
  formatYuan,
  orderStatusLabel,
} from '../utils/format';
import { PaginationBar } from './PaginationBar';

type AdminTab = 'overview' | 'orders' | 'inventory' | 'excel' | 'audit';
type OrdersSubTab = 'orders' | 'users' | 'email';
type InventorySubTab = 'skus' | 'create' | 'keys';
type ExcelSubTab = 'upload' | 'batches';

interface AdminDashboardProps {
  admin: AuthUser;
  onCatalogMutated: () => void;
}

export function AdminDashboard({ admin, onCatalogMutated }: AdminDashboardProps) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [banner, setBanner] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);

  // Overview state
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof api.getAdminOverview>> | null>(
    null
  );
  const [drillRunning, setDrillRunning] = useState(false);

  // Orders & Users state (with secondary sub-tabs)
  const [ordersSubTab, setOrdersSubTab] = useState<OrdersSubTab>('orders');
  const [orderStatusFilter, setOrderStatusFilter] = useState('all');
  const [orderSearchInput, setOrderSearchInput] = useState('');
  const [orderSearch, setOrderSearch] = useState('');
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
  const [orderActionBusy, setOrderActionBusy] = useState<string | null>(null);
  const [refundOrderTarget, setRefundOrderTarget] = useState<{
    orderNo: string;
    totalAmountCents: number;
    refundedAmountCents: number;
  } | null>(null);
  const [refundAmountYuan, setRefundAmountYuan] = useState('');
  const [refundReason, setRefundReason] = useState('管理员后台核验退款');
  const [refundOutRequestNo, setRefundOutRequestNo] = useState('');
  const [refundRecords, setRefundRecords] = useState<OrderRefundDTO[]>([]);

  // Products & Card Keys state (with secondary sub-tabs & pagination)
  const [inventorySubTab, setInventorySubTab] = useState<InventorySubTab>('skus');
  const [allProducts, setAllProducts] = useState<
    Array<ProductDTO & { lockedCount: number; voidCount: number }>
  >([]);
  const [skuPageData, setSkuPageData] = useState<{
    products: Array<ProductDTO & { lockedCount: number; voidCount: number }>;
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }>({ products: [], total: 0, page: 1, pageSize: 10, totalPages: 1 });
  const [skuSearchInput, setSkuSearchInput] = useState('');
  const [skuSearch, setSkuSearch] = useState('');
  const [skuStatusFilter, setSkuStatusFilter] = useState('all');
  const [skuPage, setSkuPage] = useState(1);
  const [skuPageSize, setSkuPageSize] = useState(10);

  const [selectedSkuIds, setSelectedSkuIds] = useState<number[]>([]);
  const [batchStatus, setBatchStatus] = useState<'' | ProductStatus>('');
  const [batchPriceYuan, setBatchPriceYuan] = useState('');
  const [batchMaxPerOrder, setBatchMaxPerOrder] = useState('');
  const [batchCategory, setBatchCategory] = useState('');

  const [newSkuForm, setNewSkuForm] = useState({
    skuCode: '',
    name: '',
    category: '',
    priceYuan: '',
    initialStockCount: '0',
    initialKeysText: '',
    maxPerOrder: '10',
    status: 'active' as ProductStatus,
    description: '',
    deliveryNote: '支付宝付款成功后系统实时自动发放卡密。',
  });
  const [creatingSku, setCreatingSku] = useState(false);

  const [keyFilterProduct, setKeyFilterProduct] = useState<string>('');
  const [keySkuSearchInput, setKeySkuSearchInput] = useState<string>('');
  const [keySkuSearch, setKeySkuSearch] = useState<string>('');
  const [keyFilterStatus, setKeyFilterStatus] = useState<string>('all');
  const [keyPage, setKeyPage] = useState(1);
  const [keyPageSize, setKeyPageSize] = useState(20);
  const [keysData, setKeysData] = useState<{
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    items: CardKeyAdminDTO[];
  }>({
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    items: [],
  });
  const [selectedKeyIds, setSelectedKeyIds] = useState<number[]>([]);
  const [revealedMap, setRevealedMap] = useState<Record<number, string>>({});

  // Excel Batch Upload state (with secondary sub-tabs)
  const [excelSubTab, setExcelSubTab] = useState<ExcelSubTab>('upload');
  const [excelMode, setExcelMode] = useState<'multi_sku_upsert' | 'single_sku'>('multi_sku_upsert');
  const [excelTargetProductId, setExcelTargetProductId] = useState<string>('');
  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [excelBusy, setExcelBusy] = useState(false);
  const [excelReport, setExcelReport] = useState<ExcelImportReport | null>(null);
  const [batches, setBatches] = useState<
    Awaited<ReturnType<typeof api.getImportBatches>>['batches']
  >([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Audit logs state
  const [auditLogs, setAuditLogs] = useState<
    Awaited<ReturnType<typeof api.getAuditLogs>>['logs']
  >([]);

  const showNotice = (type: 'ok' | 'error', text: string) => {
    setBanner({ type, text });
  };

  const loadOverview = useCallback(async () => {
    const res = await api.getAdminOverview();
    setOverview(res);
  }, []);

  const loadOrdersPage = useCallback(async () => {
    const oRes = await api.getAdminOrders({
      status: orderStatusFilter,
      search: orderSearch || undefined,
      page: orderPage,
      pageSize: orderPageSize,
    });
    setOrdersData(oRes);
  }, [orderStatusFilter, orderSearch, orderPage, orderPageSize]);

  const loadUsersAndEmailStatus = useCallback(async () => {
    const [uRes, eRes] = await Promise.all([
      api.getAdminUsers(),
      api.getAdminEmailStatus().catch(() => null),
    ]);
    setUsersData(uRes.users);
    if (eRes) setEmailStatus(eRes);
  }, []);

  const loadOrdersAndUsers = useCallback(async () => {
    await Promise.all([loadOrdersPage(), loadUsersAndEmailStatus()]);
  }, [loadOrdersPage, loadUsersAndEmailStatus]);

  const loadAllProducts = useCallback(async () => {
    const res = await api.getAdminProducts();
    setAllProducts(res.products);
    if (!excelTargetProductId && res.products.length > 0) {
      setExcelTargetProductId(String(res.products[0].id));
    }
  }, [excelTargetProductId]);

  const loadSkuPage = useCallback(async () => {
    const res = await api.getAdminProducts({
      search: skuSearch || undefined,
      status: skuStatusFilter,
      page: skuPage,
      pageSize: skuPageSize,
    });
    setSkuPageData(res);
  }, [skuSearch, skuStatusFilter, skuPage, skuPageSize]);

  const loadKeysPage = useCallback(async () => {
    const res = await api.getAdminKeys({
      productId: keyFilterProduct ? Number(keyFilterProduct) : undefined,
      skuSearch: keySkuSearch || undefined,
      status: keyFilterStatus,
      page: keyPage,
      pageSize: keyPageSize,
    });
    setKeysData(res);
  }, [keyFilterProduct, keySkuSearch, keyFilterStatus, keyPage, keyPageSize]);

  const loadProductsAndKeys = useCallback(async () => {
    await Promise.all([loadAllProducts(), loadSkuPage(), loadKeysPage()]);
  }, [loadAllProducts, loadSkuPage, loadKeysPage]);

  const loadExcelHistory = useCallback(async () => {
    const [pRes, bRes] = await Promise.all([api.getAdminProducts(), api.getImportBatches()]);
    setAllProducts(pRes.products);
    setBatches(bRes.batches);
    if (!excelTargetProductId && pRes.products.length > 0) {
      setExcelTargetProductId(String(pRes.products[0].id));
    }
  }, [excelTargetProductId]);

  const loadAuditLogs = useCallback(async () => {
    const res = await api.getAuditLogs();
    setAuditLogs(res.logs);
  }, []);

  useEffect(() => {
    setBanner(null);
  }, [tab]);

  useEffect(() => {
    const run = async () => {
      try {
        if (tab === 'overview') await loadOverview();
        if (tab === 'orders') await loadUsersAndEmailStatus();
        if (tab === 'inventory') await loadAllProducts();
        if (tab === 'excel') await loadExcelHistory();
        if (tab === 'audit') await loadAuditLogs();
      } catch (err) {
        showNotice('error', err instanceof ApiError ? err.message : '加载后台数据失败');
      }
    };
    void run();
  }, [
    tab,
    loadOverview,
    loadUsersAndEmailStatus,
    loadAllProducts,
    loadExcelHistory,
    loadAuditLogs,
  ]);

  useEffect(() => {
    if (tab !== 'orders') return;
    loadOrdersPage().catch((err) =>
      showNotice('error', err instanceof ApiError ? err.message : '加载订单台账分页数据失败')
    );
  }, [tab, loadOrdersPage]);

  useEffect(() => {
    if (tab !== 'inventory') return;
    loadSkuPage().catch((err) =>
      showNotice('error', err instanceof ApiError ? err.message : '加载商品 SKU 分页数据失败')
    );
  }, [tab, loadSkuPage]);

  useEffect(() => {
    if (tab !== 'inventory') return;
    loadKeysPage().catch((err) =>
      showNotice('error', err instanceof ApiError ? err.message : '加载卡密明细池分页数据失败')
    );
  }, [tab, loadKeysPage]);

  // Actions
  const handleRunCacheDrill = async () => {
    setDrillRunning(true);
    try {
      const res = await api.runCacheDrill();
      showNotice(
        'ok',
        `演练完成：布隆过滤器零回源拦截 ${res.drill.penetrationBlockedDelta} 次穿透探测，SingleFlight 合并 ${res.drill.singleFlightCoalescedDelta} 次并发击穿请求，共节省 ${res.drill.dbQueriesSavedDelta} 次 MySQL 查询。`
      );
      await loadOverview();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '缓存防线演练失败');
    } finally {
      setDrillRunning(false);
    }
  };

  const handleRebuildBloom = async () => {
    try {
      const res = await api.rebuildBloomFilter();
      showNotice(
        'ok',
        `布隆过滤器重建完成：已加载 ${res.warmed.products} 个商品与 ${res.warmed.orders} 笔订单指纹。`
      );
      await loadOverview();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '重建布隆过滤器失败');
    }
  };

  const handleAdminQueryAlipay = async (orderNo: string) => {
    setOrderActionBusy(orderNo);
    try {
      const res = await api.adminQueryAlipayOrder(orderNo);
      showNotice('ok', `[${orderNo}] 支付宝查询：${res.message}`);
      await loadOrdersAndUsers();
      onCatalogMutated();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '调用支付宝交易查询失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleAdminCloseAlipay = async (orderNo: string) => {
    setOrderActionBusy(orderNo);
    try {
      const res = await api.adminCloseAlipayOrder(orderNo);
      showNotice('ok', `[${orderNo}] ${res.message}`);
      await loadOrdersAndUsers();
      onCatalogMutated();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '关闭支付宝交易失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleAdminResendEmail = async (orderNo: string) => {
    setOrderActionBusy(`email:${orderNo}`);
    try {
      const res = await api.adminResendOrderEmail(orderNo);
      showNotice(res.sent ? 'ok' : 'error', `[${orderNo}] ${res.message}`);
      await loadOrdersAndUsers();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '重发订单邮件失败');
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
      showNotice('ok', res.message);
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '测试邮件发送失败');
    } finally {
      setTestEmailBusy(false);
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
      showNotice('error', '请输入大于 0 的有效退款金额');
      return;
    }
    setOrderActionBusy(refundOrderTarget.orderNo);
    try {
      const res = await api.adminRefundAlipayOrder(refundOrderTarget.orderNo, {
        refundAmountCents: cents,
        refundReason,
        outRequestNo: refundOutRequestNo.trim() || undefined,
      });
      showNotice('ok', res.message);
      setRefundRecords(res.order.refunds ?? []);
      setRefundOrderTarget({
        orderNo: res.order.orderNo,
        totalAmountCents: res.order.totalAmountCents,
        refundedAmountCents: res.order.refundedAmountCents,
      });
      await loadOrdersAndUsers();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '发起支付宝退款失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleQueryRefund = async (orderNo: string, outRequestNo: string) => {
    setOrderActionBusy(outRequestNo);
    try {
      const res = await api.adminQueryAlipayRefund(orderNo, outRequestNo);
      showNotice('ok', res.message);
      setRefundRecords(res.order.refunds ?? []);
      await loadOrdersAndUsers();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '查询支付宝退款状态失败');
    } finally {
      setOrderActionBusy(null);
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingSku) return;
    try {
      const priceCents = Math.round(Number(newSkuForm.priceYuan) * 100);
      if (!Number.isFinite(priceCents) || priceCents <= 0) {
        showNotice('error', '请输入大于 0 的单价');
        return;
      }
      const manualLines = newSkuForm.initialKeysText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const initialStockCount = Math.floor(Number(newSkuForm.initialStockCount || 0));
      if (!Number.isInteger(initialStockCount) || initialStockCount < 0 || initialStockCount > 5000) {
        showNotice('error', '初始库存余额须为 0 ~ 5000 的整数');
        return;
      }

      setCreatingSku(true);
      const res = await api.createAdminProduct({
        skuCode: newSkuForm.skuCode,
        name: newSkuForm.name,
        category: newSkuForm.category,
        description: newSkuForm.description,
        deliveryNote: newSkuForm.deliveryNote,
        priceCents,
        maxPerOrder: Number(newSkuForm.maxPerOrder) || 10,
        status: newSkuForm.status,
        initialStockCount: manualLines.length > 0 ? manualLines.length : initialStockCount,
        ...(manualLines.length > 0 ? { initialKeys: manualLines } : {}),
      });
      setNewSkuForm({
        skuCode: '',
        name: '',
        category: '',
        priceYuan: '',
        initialStockCount: '0',
        initialKeysText: '',
        maxPerOrder: '10',
        status: 'active',
        description: '',
        deliveryNote: '支付宝付款成功后系统实时自动发放卡密。',
      });
      showNotice(
        'ok',
        res.product.generatedKeyCount > 0
          ? `新商品 ${res.product.skuCode} 创建成功！已同步写入 ${res.product.generatedKeyCount} 张加密卡密（批次 ${res.product.batchNo}），当前余额 ${res.product.stockCount} 张并已推送前台。`
          : `新商品 ${res.product.skuCode} 创建成功（当前初始余额 0 张），已同步布隆过滤器与前台目录。`
      );
      setSkuPage(1);
      setKeyPage(1);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '创建商品失败');
    } finally {
      setCreatingSku(false);
    }
  };

  const handleBatchConfigureProducts = async () => {
    if (selectedSkuIds.length === 0) {
      showNotice('error', '请先勾选需要批量设置的商品 SKU');
      return;
    }
    const payload: {
      productIds: number[];
      status?: ProductStatus;
      category?: string;
      priceCents?: number;
      maxPerOrder?: number;
    } = { productIds: selectedSkuIds };

    if (batchStatus) payload.status = batchStatus;
    if (batchCategory.trim()) payload.category = batchCategory.trim();
    if (batchPriceYuan.trim()) {
      const c = Math.round(Number(batchPriceYuan) * 100);
      if (!Number.isFinite(c) || c <= 0) {
        showNotice('error', '批量单价格式无效');
        return;
      }
      payload.priceCents = c;
    }
    if (batchMaxPerOrder.trim()) {
      const m = Number(batchMaxPerOrder);
      if (!Number.isInteger(m) || m < 1) {
        showNotice('error', '批量单笔限购须为正整数');
        return;
      }
      payload.maxPerOrder = m;
    }

    try {
      const res = await api.batchConfigureProducts(payload);
      showNotice('ok', `已批量更新 ${res.updatedCount} 个商品规格，并实时推送前台刷新。`);
      setSelectedSkuIds([]);
      setBatchStatus('');
      setBatchPriceYuan('');
      setBatchMaxPerOrder('');
      setBatchCategory('');
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '批量配置失败');
    }
  };

  const handleRevealKey = async (id: number) => {
    try {
      const res = await api.revealAdminKey(id);
      setRevealedMap((prev) => ({ ...prev, [id]: res.keyCode }));
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '读取明文失败');
    }
  };

  const handleVoidSelectedKeys = async () => {
    if (selectedKeyIds.length === 0) return;
    try {
      const res = await api.voidAdminKeys(selectedKeyIds);
      showNotice(
        'ok',
        `已安全作废 ${res.voidedCount} 张可售卡密${res.skippedProtectedCount > 0 ? `（已自动跳过 ${res.skippedProtectedCount} 张已锁定或已售出卡密）` : ''}，前台库存已同步更新。`
      );
      setSelectedKeyIds([]);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '作废卡密失败');
    }
  };

  const handleExcelSubmit = async (dryRun: boolean) => {
    if (!excelFile) {
      showNotice('error', '请先选择或拖拽一个 .xlsx / .csv 文件');
      return;
    }
    if (excelMode === 'single_sku' && !excelTargetProductId) {
      showNotice('error', '请先选择要补货的目标商品 SKU');
      return;
    }

    setExcelBusy(true);
    setBanner(null);
    try {
      const fd = new FormData();
      fd.append('file', excelFile);
      fd.append('mode', excelMode);
      fd.append('dryRun', String(dryRun));
      if (excelMode === 'single_sku') {
        fd.append('targetProductId', excelTargetProductId);
      }

      const res = await api.importExcel(fd);
      setExcelReport(res.report);

      if (dryRun) {
        showNotice(
          'ok',
          `干跑预校验完成：共扫描 ${res.report.totalRows} 行，其中 ${res.report.validRows} 行可入库（重复 ${res.report.duplicateInFile + res.report.duplicateInDb} 行，异常 ${res.report.invalidRows} 行）。核对无误后点击「确认正式入库」。`
        );
      } else {
        showNotice(
          'ok',
          `批次 ${res.report.batchNo} 事务入库成功：已加密写入 ${res.report.insertedRows} 张卡密，前台余额已通过 SSE 实时更新！`
        );
        await loadExcelHistory();
        onCatalogMutated();
      }
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : 'Excel 导入处理失败');
    } finally {
      setExcelBusy(false);
    }
  };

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
            当前登录：{admin.username.toLowerCase() === 'admin' ? '账号' : <span className="mono">{admin.username}</span>} · 所有敏感操作写入 MySQL 审计表
          </p>
        </div>
        <button
          type="button"
          className="kv-btn kv-btn-subtle kv-btn-sm"
          onClick={() => {
            if (tab === 'overview') void loadOverview();
            if (tab === 'orders') void loadOrdersAndUsers();
            if (tab === 'inventory') void loadProductsAndKeys();
            if (tab === 'excel') void loadExcelHistory();
            if (tab === 'audit') void loadAuditLogs();
          }}
        >
          刷新当前视图
        </button>
      </div>

      <nav className="kv-subnav" aria-label="后台模块导航">
        {[
          { id: 'overview', label: '总览与缓存防线' },
          { id: 'orders', label: '订单与用户台账' },
          { id: 'inventory', label: '商品与卡密配置' },
          { id: 'excel', label: 'Excel 批量上传中心' },
          { id: 'audit', label: '安全审计日志' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            className={`kv-subnav-btn ${tab === item.id ? 'is-active' : ''}`}
            onClick={() => setTab(item.id as AdminTab)}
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

      {/* TAB 1: OVERVIEW & CACHE GUARD */}
      {tab === 'overview' && overview && (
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
                <span className="kv-panel-title">
                  缓存穿透 / 缓存击穿 / 缓存雪崩实时防线监控
                </span>
                <span
                  className="mono"
                  style={{ marginLeft: 12, fontSize: 12, color: 'var(--kv-ink-muted)' }}
                >
                  MODE: {overview.cacheMetrics.mode.toUpperCase()}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  onClick={handleRebuildBloom}
                >
                  重建布隆过滤器
                </button>
                <button
                  type="button"
                  className="kv-btn kv-btn-primary kv-btn-sm"
                  disabled={drillRunning}
                  onClick={handleRunCacheDrill}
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
      )}

      {/* TAB 2: ORDERS & USERS (Secondary Sub-Tabs: no vertical scrolling required) */}
      {tab === 'orders' && (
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
              <span>支付成功自动邮件通知服务（SMTP）</span>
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
                  <span className="kv-panel-title">支付成功自动邮件通知服务（SMTP）</span>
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
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ fontSize: 13, color: 'var(--kv-ink-secondary)', flex: '1 1 320px' }}>
                  {!emailStatus
                    ? '正在读取 SMTP 邮件服务运行状态...'
                    : emailStatus.configured
                      ? 'SMTP 已就绪：买家支付宝付款并自动发货后，系统将自动发送完整订单核对单与卡密凭证至其下单填写的接收与核对邮箱（失败自动重试，后台可随时手动重发）。'
                      : (emailStatus.missingMessage ??
                        '尚未配置 SMTP 参数。请在项目根目录 .env 中设置 SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASS 后重启后端。')}
                </div>
                <form
                  onSubmit={(e) => void handleSendTestEmail(e)}
                  style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                >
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
                    {testEmailBusy ? '发送中...' : '发送测试邮件'}
                  </button>
                </form>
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
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}
              >
                <select
                  className="kv-select"
                  style={{ width: 150, height: 32 }}
                  value={orderStatusFilter}
                  onChange={(e) => {
                    setOrderStatusFilter(e.target.value);
                    setOrderPage(1);
                  }}
                >
                  <option value="all">全部状态</option>
                  <option value="delivered">已发货</option>
                  <option value="pending_payment">待支付（锁库）</option>
                  <option value="expired">已超时释放</option>
                  <option value="cancelled">已取消</option>
                  <option value="refunded">已退款</option>
                </select>
                <input
                  className="kv-input"
                  style={{ width: 240, height: 32 }}
                  placeholder="搜索订单号 / 邮箱 / 账号 / SKU"
                  value={orderSearchInput}
                  onChange={(e) => setOrderSearchInput(e.target.value)}
                />
                <button type="submit" className="kv-btn kv-btn-subtle kv-btn-sm">
                  筛选
                </button>
                {(orderSearch || orderStatusFilter !== 'all') && (
                  <button
                    type="button"
                    className="kv-btn kv-btn-subtle kv-btn-sm"
                    onClick={() => {
                      setOrderSearchInput('');
                      setOrderSearch('');
                      setOrderStatusFilter('all');
                      setOrderPage(1);
                    }}
                  >
                    重置
                  </button>
                )}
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
                    <th className="kv-num-col">总额</th>
                    <th>状态</th>
                    <th>已发卡密（脱敏）</th>
                    <th>下单 / 发货时间</th>
                    <th>支付宝操作</th>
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
                              {o.paymentTradeNo || (o.paymentChannel === 'alipay' ? '支付宝 ALIPAY' : o.paymentChannel)}
                            </div>
                          </td>
                          <td>
                            <div>{o.buyerUsername}</div>
                            <div className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                              {o.contactEmail}
                            </div>
                            {o.emailNotification && (() => {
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
                              <div className="mono" style={{ fontSize: 11, color: 'var(--kv-ink-muted)', marginTop: 2 }}>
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
        </div>
      )}

      {/* TAB 3: SKUs & CARD KEYS (Secondary Sub-Tabs: no vertical scrolling required) */}
      {tab === 'inventory' && (
        <div className="kv-page-flex">
          <div className="kv-segment-bar" role="tablist" aria-label="商品与卡密配置子页面">
            <button
              type="button"
              role="tab"
              aria-selected={inventorySubTab === 'skus'}
              className={`kv-segment-btn ${inventorySubTab === 'skus' ? 'is-active' : ''}`}
              onClick={() => setInventorySubTab('skus')}
            >
              <span>商品 SKU 规格管理与批量配置</span>
              <span className="kv-segment-badge">{skuPageData.total}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inventorySubTab === 'create'}
              className={`kv-segment-btn ${inventorySubTab === 'create' ? 'is-active' : ''}`}
              onClick={() => setInventorySubTab('create')}
            >
              <span>新增卡密商品 SKU</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inventorySubTab === 'keys'}
              className={`kv-segment-btn ${inventorySubTab === 'keys' ? 'is-active' : ''}`}
              onClick={() => setInventorySubTab('keys')}
            >
              <span>卡密库存明细池</span>
              <span className="kv-segment-badge">{keysData.total}</span>
            </button>
          </div>

          {/* SUB-PAGE 1: Batch Configure Products + Server Pagination */}
          {inventorySubTab === 'skus' && (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">
                  商品 SKU 规格管理与批量配置（共 {skuPageData.total} 项 · 已勾选 {selectedSkuIds.length} 项）
                </span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setSkuPage(1);
                      setSelectedSkuIds([]);
                      setSkuSearch(skuSearchInput.trim());
                    }}
                    style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}
                  >
                    <input
                      className="kv-input"
                      style={{ width: 190, height: 32 }}
                      placeholder="模糊搜索 SKU / 名称 / 分类"
                      value={skuSearchInput}
                      onChange={(e) => setSkuSearchInput(e.target.value)}
                    />
                    <select
                      className="kv-select"
                      style={{ width: 108, height: 32 }}
                      value={skuStatusFilter}
                      onChange={(e) => {
                        setSkuStatusFilter(e.target.value);
                        setSkuPage(1);
                        setSelectedSkuIds([]);
                      }}
                    >
                      <option value="all">全部状态</option>
                      <option value="active">在售</option>
                      <option value="inactive">已下架</option>
                    </select>
                    <button type="submit" className="kv-btn kv-btn-subtle kv-btn-sm">
                      查询
                    </button>
                    {(skuSearch || skuStatusFilter !== 'all') && (
                      <button
                        type="button"
                        className="kv-btn kv-btn-subtle kv-btn-sm"
                        onClick={() => {
                          setSkuSearchInput('');
                          setSkuSearch('');
                          setSkuStatusFilter('all');
                          setSkuPage(1);
                          setSelectedSkuIds([]);
                        }}
                      >
                        重置
                      </button>
                    )}
                  </form>
                </div>
              </div>

              <div
                className="kv-pin"
                style={{
                  padding: '12px var(--kv-space-5)',
                  borderBottom: '1px solid var(--kv-border-subtle)',
                  background: 'var(--kv-surface)',
                  display: 'flex',
                  gap: 8,
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)' }}>
                  勾选下方商品后可一键批量调整上架状态、分类、单价或限购：
                </span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <select
                    className="kv-select"
                    style={{ width: 120, height: 32 }}
                    value={batchStatus}
                    onChange={(e) => setBatchStatus(e.target.value as '' | ProductStatus)}
                  >
                    <option value="">状态不变</option>
                    <option value="active">批量上架</option>
                    <option value="inactive">批量下架</option>
                  </select>
                  <input
                    className="kv-input"
                    style={{ width: 110, height: 32 }}
                    placeholder="改分类"
                    value={batchCategory}
                    onChange={(e) => setBatchCategory(e.target.value)}
                  />
                  <input
                    className="kv-input mono"
                    style={{ width: 100, height: 32 }}
                    placeholder="改单价/元"
                    value={batchPriceYuan}
                    onChange={(e) => setBatchPriceYuan(e.target.value)}
                  />
                  <input
                    className="kv-input mono"
                    style={{ width: 96, height: 32 }}
                    placeholder="改限购"
                    value={batchMaxPerOrder}
                    onChange={(e) => setBatchMaxPerOrder(e.target.value)}
                  />
                  <button
                    type="button"
                    className="kv-btn kv-btn-primary kv-btn-sm"
                    disabled={selectedSkuIds.length === 0}
                    onClick={handleBatchConfigureProducts}
                  >
                    应用批量设置
                  </button>
                </div>
              </div>

              <div className="kv-table-scroll">
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}>
                        <input
                          type="checkbox"
                          aria-label="全选当前页商品"
                          checked={
                            skuPageData.products.length > 0 &&
                            skuPageData.products.every((p) => selectedSkuIds.includes(p.id))
                          }
                          onChange={(e) =>
                            setSelectedSkuIds(
                              e.target.checked ? skuPageData.products.map((p) => p.id) : []
                            )
                          }
                        />
                      </th>
                      <th>SKU 编码</th>
                      <th>商品名称 / 分类</th>
                      <th className="kv-num-col">单价</th>
                      <th className="kv-num-col">可售余额</th>
                      <th className="kv-num-col">锁库中</th>
                      <th className="kv-num-col">累计已售</th>
                      <th className="kv-num-col">限购</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {skuPageData.products.length === 0 ? (
                      <tr>
                        <td colSpan={10} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                          未查询到符合条件的商品 SKU
                        </td>
                      </tr>
                    ) : (
                      skuPageData.products.map((p) => (
                        <tr key={p.id}>
                          <td>
                            <input
                              type="checkbox"
                              checked={selectedSkuIds.includes(p.id)}
                              onChange={(e) =>
                                setSelectedSkuIds((prev) =>
                                  e.target.checked ? [...prev, p.id] : prev.filter((x) => x !== p.id)
                                )
                              }
                            />
                          </td>
                          <td className="mono">{p.skuCode}</td>
                          <td>
                            <div style={{ fontWeight: 500 }}>{p.name}</div>
                            <div style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>{p.category}</div>
                          </td>
                          <td className="kv-num-col">{formatYuan(p.priceCents)}</td>
                          <td
                            className="kv-num-col"
                            style={{
                              fontWeight: 500,
                              color: p.stockCount === 0 ? 'var(--kv-led-off)' : 'var(--kv-led-ok)',
                            }}
                          >
                            {p.stockCount}
                          </td>
                          <td className="kv-num-col">{p.lockedCount}</td>
                          <td className="kv-num-col">{p.soldCount}</td>
                          <td className="kv-num-col">{p.maxPerOrder}</td>
                          <td>
                            <span
                              className={`kv-status-tag ${p.status === 'active' ? 'is-ok' : 'is-off'}`}
                            >
                              <span
                                className={`kv-led ${p.status === 'active' ? 'kv-led-ok' : 'kv-led-off'}`}
                              />
                              <span>{p.status === 'active' ? '在售' : '已下架'}</span>
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="kv-btn kv-btn-subtle kv-btn-sm"
                              onClick={() => {
                                setKeyFilterProduct('');
                                setKeySkuSearchInput(p.skuCode);
                                setKeySkuSearch(p.skuCode);
                                setKeyPage(1);
                                setSelectedKeyIds([]);
                                setInventorySubTab('keys');
                              }}
                            >
                              查看卡密
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <PaginationBar
                total={skuPageData.total}
                page={skuPageData.page}
                pageSize={skuPageData.pageSize}
                totalPages={skuPageData.totalPages}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="个 SKU"
                onPageChange={(next) => {
                  setSkuPage(next);
                  setSelectedSkuIds([]);
                }}
                onPageSizeChange={(size) => {
                  setSkuPageSize(size);
                  setSkuPage(1);
                  setSelectedSkuIds([]);
                }}
              />
            </section>
          )}

          {/* SUB-PAGE 2: Create New SKU (with Initial Stock Balance & Optional Manual Keys) */}
          {inventorySubTab === 'create' && (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">新增卡密商品 SKU 与初始余额配置</span>
                <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                  CREATE SKU &amp; INITIAL BALANCE
                </span>
              </div>
              <form
                onSubmit={handleCreateProduct}
                className="kv-panel-body kv-scroll-body"
                style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
              >
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                    gap: 14,
                  }}
                >
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-code">
                      SKU 编码（唯一标识）
                    </label>
                    <input
                      id="new-sku-code"
                      className="kv-input mono"
                      required
                      placeholder="例如：PRO-MONTH-30"
                      value={newSkuForm.skuCode}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, skuCode: e.target.value })}
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-name">
                      商品名称
                    </label>
                    <input
                      id="new-sku-name"
                      className="kv-input"
                      required
                      placeholder="输入卡密商品名称"
                      value={newSkuForm.name}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, name: e.target.value })}
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-cat">
                      商品分类
                    </label>
                    <input
                      id="new-sku-cat"
                      className="kv-input"
                      required
                      placeholder="例如：软件授权 / 算力服务"
                      value={newSkuForm.category}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, category: e.target.value })}
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-price">
                      单价（元）
                    </label>
                    <input
                      id="new-sku-price"
                      className="kv-input mono"
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      placeholder="例如：39.00"
                      value={newSkuForm.priceYuan}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, priceYuan: e.target.value })}
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-balance">
                      初始卡密余额（张，0–5000）
                    </label>
                    <input
                      id="new-sku-balance"
                      className="kv-input mono"
                      type="number"
                      min="0"
                      max="5000"
                      required
                      disabled={newSkuForm.initialKeysText.trim().length > 0}
                      placeholder="输入初始库存数量，如 20"
                      value={
                        newSkuForm.initialKeysText.trim().length > 0
                          ? String(
                              newSkuForm.initialKeysText
                                .split(/\r?\n/)
                                .filter((l) => l.trim().length > 0).length
                            )
                          : newSkuForm.initialStockCount
                      }
                      onChange={(e) =>
                        setNewSkuForm({ ...newSkuForm, initialStockCount: e.target.value })
                      }
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-max">
                      单笔限购（张）
                    </label>
                    <input
                      id="new-sku-max"
                      className="kv-input mono"
                      type="number"
                      min="1"
                      max="500"
                      required
                      value={newSkuForm.maxPerOrder}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, maxPerOrder: e.target.value })}
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-status">
                      初始上架状态
                    </label>
                    <select
                      id="new-sku-status"
                      className="kv-select"
                      value={newSkuForm.status}
                      onChange={(e) =>
                        setNewSkuForm({ ...newSkuForm, status: e.target.value as ProductStatus })
                      }
                    >
                      <option value="active">立即上架（前台可见）</option>
                      <option value="inactive">暂不上架（仅后台可见）</option>
                    </select>
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-desc">
                      商品简介说明
                    </label>
                    <input
                      id="new-sku-desc"
                      className="kv-input"
                      placeholder="简要说明适用范围与有效期"
                      value={newSkuForm.description}
                      onChange={(e) => setNewSkuForm({ ...newSkuForm, description: e.target.value })}
                    />
                  </div>
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="new-sku-delivery">
                    发货提示文案
                  </label>
                  <input
                    id="new-sku-delivery"
                    className="kv-input"
                    value={newSkuForm.deliveryNote}
                    onChange={(e) => setNewSkuForm({ ...newSkuForm, deliveryNote: e.target.value })}
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="new-sku-keys">
                    自定义初始卡密明细（可选，每行一条；留空则按上方「初始卡密余额」自动生成 AES-256-GCM 加密卡密入池）
                  </label>
                  <textarea
                    id="new-sku-keys"
                    className="kv-textarea mono"
                    rows={4}
                    placeholder={'可选：直接粘贴现成卡密，每行一条，例如：\nPRO30-8A2F-91BC-0001\nPRO30-8A2F-91BC-0002'}
                    value={newSkuForm.initialKeysText}
                    onChange={(e) =>
                      setNewSkuForm({ ...newSkuForm, initialKeysText: e.target.value })
                    }
                  />
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)' }}>
                    {newSkuForm.initialKeysText.trim().length > 0
                      ? `已检测到 ${
                          newSkuForm.initialKeysText
                            .split(/\r?\n/)
                            .filter((l) => l.trim().length > 0).length
                        } 条自定义卡密，提交后将以该数量作为商品初始可售余额。`
                      : Number(newSkuForm.initialStockCount) > 0
                        ? `提交后将在同一事务内自动生成 ${Math.floor(Number(newSkuForm.initialStockCount))} 条加密卡密写入库存池并实时推送前台余额。`
                        : '当前初始余额为 0 张，创建后可随时在「Excel 批量上传中心」补货。'}
                  </span>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle"
                      onClick={() => setInventorySubTab('skus')}
                    >
                      返回 SKU 列表
                    </button>
                    <button type="submit" className="kv-btn kv-btn-primary" disabled={creatingSku}>
                      {creatingSku ? '正在事务建档入库...' : '创建 SKU 并写入余额'}
                    </button>
                  </div>
                </div>
              </form>
            </section>
          )}

          {/* SUB-PAGE 3: Card-Key Pool Table with Fuzzy SKU Search & Server Pagination */}
          {inventorySubTab === 'keys' && (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">卡密库存明细池（共 {keysData.total} 张）</span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setKeyPage(1);
                      setSelectedKeyIds([]);
                      setKeySkuSearch(keySkuSearchInput.trim());
                    }}
                    style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}
                  >
                    <input
                      className="kv-input mono"
                      style={{ width: 210, height: 32 }}
                      placeholder="模糊查询 SKU / 商品名 / 批次"
                      value={keySkuSearchInput}
                      onChange={(e) => setKeySkuSearchInput(e.target.value)}
                    />
                    <button type="submit" className="kv-btn kv-btn-subtle kv-btn-sm">
                      查询
                    </button>
                  </form>

                  <select
                    className="kv-select"
                    style={{ width: 175, height: 32 }}
                    value={keyFilterProduct}
                    onChange={(e) => {
                      setKeyFilterProduct(e.target.value);
                      setKeyPage(1);
                      setSelectedKeyIds([]);
                    }}
                  >
                    <option value="">全部商品 SKU</option>
                    {allProducts.map((p) => (
                      <option key={p.id} value={String(p.id)}>
                        {p.skuCode} ({p.stockCount})
                      </option>
                    ))}
                  </select>

                  <select
                    className="kv-select"
                    style={{ width: 128, height: 32 }}
                    value={keyFilterStatus}
                    onChange={(e) => {
                      setKeyFilterStatus(e.target.value);
                      setKeyPage(1);
                      setSelectedKeyIds([]);
                    }}
                  >
                    <option value="all">全部状态</option>
                    <option value="available">可售余额</option>
                    <option value="locked">下单预占中</option>
                    <option value="sold">已发放</option>
                    <option value="void">已作废</option>
                  </select>

                  {(keySkuSearch || keyFilterProduct || keyFilterStatus !== 'all') && (
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle kv-btn-sm"
                      onClick={() => {
                        setKeySkuSearchInput('');
                        setKeySkuSearch('');
                        setKeyFilterProduct('');
                        setKeyFilterStatus('all');
                        setKeyPage(1);
                        setSelectedKeyIds([]);
                      }}
                    >
                      重置
                    </button>
                  )}

                  <button
                    type="button"
                    className="kv-btn kv-btn-danger kv-btn-sm"
                    disabled={selectedKeyIds.length === 0}
                    onClick={handleVoidSelectedKeys}
                  >
                    作废所选未售卡密（{selectedKeyIds.length}）
                  </button>
                </div>
              </div>

              <div className="kv-table-scroll">
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}>
                        <input
                          type="checkbox"
                          aria-label="全选当前页可售卡密"
                          checked={
                            keysData.items.some((k) => k.status === 'available') &&
                            keysData.items
                              .filter((k) => k.status === 'available')
                              .every((k) => selectedKeyIds.includes(k.id))
                          }
                          onChange={(e) =>
                            setSelectedKeyIds(
                              e.target.checked
                                ? keysData.items
                                    .filter((k) => k.status === 'available')
                                    .map((k) => k.id)
                                : []
                            )
                          }
                        />
                      </th>
                      <th>ID</th>
                      <th>SKU / 商品名称</th>
                      <th>卡密（默认脱敏）</th>
                      <th>批次号 / 备注</th>
                      <th>状态</th>
                      <th>关联订单</th>
                      <th>明文审计</th>
                    </tr>
                  </thead>
                  <tbody>
                    {keysData.items.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                          未查询到符合条件的卡密记录
                        </td>
                      </tr>
                    ) : (
                      keysData.items.map((k) => {
                        const st = cardKeyStatusLabel(k.status);
                        return (
                          <tr key={k.id}>
                            <td>
                              <input
                                type="checkbox"
                                disabled={k.status !== 'available'}
                                checked={selectedKeyIds.includes(k.id)}
                                onChange={(e) =>
                                  setSelectedKeyIds((prev) =>
                                    e.target.checked
                                      ? [...prev, k.id]
                                      : prev.filter((x) => x !== k.id)
                                  )
                                }
                              />
                            </td>
                            <td className="mono">{k.id}</td>
                            <td>
                              <div className="mono">{k.skuCode}</div>
                              <div style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                                {k.productName}
                              </div>
                            </td>
                            <td className="mono" style={{ fontWeight: 500 }}>
                              {revealedMap[k.id] ?? k.keyMask}
                            </td>
                            <td>
                              <div className="mono" style={{ fontSize: 12 }}>
                                {k.batchNo}
                              </div>
                              {k.remark && (
                                <div style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                                  {k.remark}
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
                              {k.orderNo || '—'}
                            </td>
                            <td>
                              {revealedMap[k.id] ? (
                                <span style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                                  已审计显示
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="kv-btn kv-btn-subtle kv-btn-sm"
                                  onClick={() => void handleRevealKey(k.id)}
                                >
                                  审计解密
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              <PaginationBar
                total={keysData.total}
                page={keysData.page}
                pageSize={keysData.pageSize}
                totalPages={keysData.totalPages}
                pageSizeOptions={[10, 20, 50, 100]}
                itemLabel="张卡密"
                onPageChange={(next) => {
                  setKeyPage(next);
                  setSelectedKeyIds([]);
                }}
                onPageSizeChange={(size) => {
                  setKeyPageSize(size);
                  setKeyPage(1);
                  setSelectedKeyIds([]);
                }}
              />
            </section>
          )}
        </div>
      )}

      {/* TAB 4: EXCEL BATCH UPLOAD CENTER (Secondary Sub-Tabs) */}
      {tab === 'excel' && (
        <div className="kv-page-flex">
          <div className="kv-segment-bar" role="tablist" aria-label="Excel 批量上传子页面">
            <button
              type="button"
              role="tab"
              aria-selected={excelSubTab === 'upload'}
              className={`kv-segment-btn ${excelSubTab === 'upload' ? 'is-active' : ''}`}
              onClick={() => setExcelSubTab('upload')}
            >
              <span>Excel 批量配置与上传校验</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={excelSubTab === 'batches'}
              className={`kv-segment-btn ${excelSubTab === 'batches' ? 'is-active' : ''}`}
              onClick={() => setExcelSubTab('batches')}
            >
              <span>历史 Excel 批量导入批次记录</span>
              <span className="kv-segment-badge">{batches.length}</span>
            </button>
          </div>

          {excelSubTab === 'upload' && (
          <section className="kv-panel kv-scroll-panel">
            <div className="kv-panel-head">
              <span className="kv-panel-title">Excel 批量配置卡密与一键导入中心</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <a
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  style={{ textDecoration: 'none' }}
                  href="/api/admin/excel/template?mode=multi_sku_upsert"
                >
                  下载多商品配置+卡密模板 (.xlsx)
                </a>
                <a
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  style={{ textDecoration: 'none' }}
                  href="/api/admin/excel/template?mode=single_sku"
                >
                  下载单商品补货模板 (.xlsx)
                </a>
              </div>
            </div>

            <div className="kv-panel-body kv-scroll-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div className="kv-field" style={{ minWidth: 260 }}>
                  <label className="kv-label">导入模式</label>
                  <select
                    className="kv-select"
                    value={excelMode}
                    onChange={(e) => {
                      setExcelMode(e.target.value as 'multi_sku_upsert' | 'single_sku');
                      setExcelReport(null);
                    }}
                  >
                    <option value="multi_sku_upsert">
                      模式 A：多商品 SKU 批量设置 + 卡密入库（支持新建/调价/限购）
                    </option>
                    <option value="single_sku">模式 B：为指定单一商品快速批量补货</option>
                  </select>
                </div>

                {excelMode === 'single_sku' && (
                  <div className="kv-field" style={{ minWidth: 260 }}>
                    <label className="kv-label">目标商品 SKU</label>
                    <select
                      className="kv-select"
                      value={excelTargetProductId}
                      onChange={(e) => setExcelTargetProductId(e.target.value)}
                    >
                      {allProducts.map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.skuCode} — {p.name}（当前余额 {p.stockCount}）
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div
                className={`kv-dropzone ${dragging ? 'is-dragging' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) {
                    setExcelFile(f);
                    setExcelReport(null);
                  }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.csv"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null;
                    setExcelFile(f);
                    setExcelReport(null);
                  }}
                />
                <div style={{ fontWeight: 500, marginBottom: 4 }}>
                  {excelFile
                    ? `已选择文件：${excelFile.name}（${(excelFile.size / 1024).toFixed(1)} KB）`
                    : '点击或拖拽 Excel (.xlsx) / CSV 文件到此区域'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                  支持单次最多 10,000 行 / 5 MB；自动执行 AES-256-GCM 加密入库、文件内去重、库内 HMAC 指纹去重与行级格式校核
                </div>
              </div>

              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="kv-btn"
                  disabled={!excelFile || excelBusy}
                  onClick={() => void handleExcelSubmit(true)}
                >
                  {excelBusy ? '正在解析校验...' : '1. 干跑预校验（Dry-Run 预览，不写库）'}
                </button>
                <button
                  type="button"
                  className="kv-btn kv-btn-primary"
                  disabled={!excelFile || excelBusy}
                  onClick={() => void handleExcelSubmit(false)}
                >
                  {excelBusy ? '正在事务写入 MySQL...' : '2. 确认正式入库并同步前台余额'}
                </button>
              </div>

              {excelReport && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
                  <div className="kv-kpi-grid" style={{ marginBottom: 0 }}>
                    <div className="kv-kpi-cell">
                      <span className="kv-metric-label">扫描总数据行</span>
                      <span className="mono" style={{ fontSize: 22 }}>
                        {excelReport.totalRows}
                      </span>
                    </div>
                    <div className="kv-kpi-cell">
                      <span className="kv-metric-label">
                        {excelReport.dryRun ? '预计可入库' : '已成功入库'}
                      </span>
                      <span className="mono" style={{ fontSize: 22, color: 'var(--kv-led-ok)' }}>
                        {excelReport.dryRun ? excelReport.validRows : excelReport.insertedRows}
                      </span>
                    </div>
                    <div className="kv-kpi-cell">
                      <span className="kv-metric-label">重复拦截（文件 / 库内）</span>
                      <span className="mono" style={{ fontSize: 22, color: 'var(--kv-led-warn)' }}>
                        {excelReport.duplicateInFile} / {excelReport.duplicateInDb}
                      </span>
                    </div>
                    <div className="kv-kpi-cell">
                      <span className="kv-metric-label">格式异常行</span>
                      <span className="mono" style={{ fontSize: 22, color: 'var(--kv-led-off)' }}>
                        {excelReport.invalidRows}
                      </span>
                    </div>
                  </div>

                  {excelReport.affectedSkus.length > 0 && (
                    <div className="kv-table-wrap" style={{ border: '1px solid var(--kv-border)' }}>
                      <table className="kv-table">
                        <thead>
                          <tr>
                            <th>影响 SKU 编码</th>
                            <th>商品名称</th>
                            <th className="kv-num-col">本次新增张数</th>
                            <th className="kv-num-col">
                              {excelReport.dryRun ? '入库后预计余额' : '入库后最新余额'}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {excelReport.affectedSkus.map((s) => (
                            <tr key={s.skuCode}>
                              <td className="mono">{s.skuCode}</td>
                              <td>{s.productName}</td>
                              <td className="kv-num-col" style={{ color: 'var(--kv-led-ok)' }}>
                                +{s.addedCount}
                              </td>
                              <td className="kv-num-col" style={{ fontWeight: 500 }}>
                                {s.newStockCount}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {excelReport.issues.length > 0 && (
                    <div className="kv-table-wrap" style={{ border: '1px solid var(--kv-border)' }}>
                      <table className="kv-table">
                        <thead>
                          <tr>
                            <th>Excel 行号</th>
                            <th>异常 / 跳过原因</th>
                            <th>原始摘要</th>
                          </tr>
                        </thead>
                        <tbody>
                          {excelReport.issues.map((iss, idx) => (
                            <tr key={`${iss.rowNumber}-${idx}`}>
                              <td className="mono">第 {iss.rowNumber} 行</td>
                              <td style={{ color: 'var(--kv-led-off)' }}>{iss.reason}</td>
                              <td className="mono" style={{ fontSize: 12 }}>
                                {iss.rawPreview}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
          )}

          {excelSubTab === 'batches' && (
          <section className="kv-panel kv-scroll-panel">
            <div className="kv-panel-head">
              <span className="kv-panel-title">历史 Excel 批量导入批次记录</span>
            </div>
            <div className="kv-table-scroll">
              <table className="kv-table">
                <thead>
                  <tr>
                    <th>批次号</th>
                    <th>文件名</th>
                    <th>模式</th>
                    <th>操作员</th>
                    <th className="kv-num-col">总行 / 成功 / 重复 / 异常</th>
                    <th>导入时间</th>
                  </tr>
                </thead>
                <tbody>
                  {batches.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                        暂无 Excel 批量导入记录
                      </td>
                    </tr>
                  ) : (
                    batches.map((b) => (
                      <tr key={b.id}>
                        <td className="mono">{b.batchNo}</td>
                        <td>{b.filename}</td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {b.mode === 'single_sku' ? `单品(${b.targetSkuCode})` : '多品配置'}
                        </td>
                        <td className="mono">{b.adminUsername}</td>
                        <td className="kv-num-col">
                          {b.totalRows} / <span style={{ color: 'var(--kv-led-ok)' }}>{b.insertedRows}</span> /{' '}
                          {b.duplicateRows} / {b.invalidRows}
                        </td>
                        <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                          {formatTime(b.createdAt)}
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
      )}

      {/* TAB 5: AUDIT LOGS */}
      {tab === 'audit' && (
        <section className="kv-panel kv-scroll-panel">
          <div className="kv-panel-head">
            <span className="kv-panel-title">安全与操作审计日志（最近 80 条）</span>
          </div>
          <div className="kv-table-scroll">
            <table className="kv-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作者</th>
                  <th>动作</th>
                  <th>目标对象</th>
                  <th>来源 IP</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                      {formatTime(log.createdAt)}
                    </td>
                    <td className="mono">
                      {log.actorUsername} ({log.actorRole})
                    </td>
                    <td className="mono" style={{ fontWeight: 500 }}>
                      {log.action}
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {log.targetType}
                      {log.targetId ? `:${log.targetId}` : ''}
                    </td>
                    <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                      {log.ipAddress || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Alipay Refund & Refund Query Modal */}
      {refundOrderTarget && (
        <div className="kv-modal-backdrop" role="dialog" aria-modal="true" aria-label="支付宝退款与退款查询">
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
                <div className="kv-alert kv-alert-ok">
                  该订单已全额退款成功，无需重复发起退款。
                </div>
              ) : (
                <form onSubmit={handleSubmitRefund} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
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
