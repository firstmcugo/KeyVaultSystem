import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AdminOrderNotificationRecordDTO,
  AdminRestockAlertSettingsDTO,
  AuthUser,
  CardKeyAdminDTO,
  EmailRuntimeStatusDTO,
  ExcelImportReport,
  OrderRefundDTO,
  ProductDTO,
  ProductStatus,
  ProductType,
  StockoutNotificationRecordDTO,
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

interface ParsedAppendKeysSummary {
  totalLines: number;
  uniqueKeys: string[];
  duplicates: Array<{ key: string; lines: number[] }>;
  invalidLines: Array<{ line: number; key: string }>;
}

function parseAppendKeysInput(rawText: string): ParsedAppendKeysSummary {
  const lines = rawText.split(/\r?\n/);
  const uniqueKeys: string[] = [];
  const invalidLines: Array<{ line: number; key: string }> = [];
  const occurrences = new Map<string, number[]>();
  let totalLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    totalLines += 1;
    const lineNo = i + 1;
    if (trimmed.length < 4 || trimmed.length > 256 || /[\r\n\t\x00-\x1f]/.test(trimmed)) {
      invalidLines.push({ line: lineNo, key: trimmed });
    }
    const prev = occurrences.get(trimmed);
    if (prev) {
      prev.push(lineNo);
    } else {
      occurrences.set(trimmed, [lineNo]);
      uniqueKeys.push(trimmed);
    }
  }

  const duplicates: Array<{ key: string; lines: number[] }> = [];
  for (const [key, lineNos] of occurrences.entries()) {
    if (lineNos.length > 1) {
      duplicates.push({ key, lines: lineNos });
    }
  }

  return { totalLines, uniqueKeys, duplicates, invalidLines };
}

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
  const [restockSettings, setRestockSettings] = useState<AdminRestockAlertSettingsDTO | null>(null);
  const [restockEmailInput, setRestockEmailInput] = useState('');
  const [restockAlerts, setRestockAlerts] = useState<StockoutNotificationRecordDTO[]>([]);
  const [adminOrderAlerts, setAdminOrderAlerts] = useState<AdminOrderNotificationRecordDTO[]>([]);
  const [restockSaveBusy, setRestockSaveBusy] = useState(false);
  const [restockTestBusy, setRestockTestBusy] = useState(false);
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
    productType: 'card_key' as 'card_key' | 'account',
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

  const [editingProduct, setEditingProduct] = useState<
    (ProductDTO & { lockedCount: number; voidCount: number }) | null
  >(null);
  const [editSkuForm, setEditSkuForm] = useState({
    productType: 'card_key' as ProductType,
    skuCode: '',
    name: '',
    category: '',
    priceYuan: '',
    appendKeysText: '',
    maxPerOrder: '10',
    status: 'active' as ProductStatus,
    description: '',
    deliveryNote: '',
  });
  const [editSkuError, setEditSkuError] = useState<string | null>(null);
  const [editDbDuplicateKeys, setEditDbDuplicateKeys] = useState<
    Array<{ key: string; line?: number; existingSkuCode?: string | null; existingStatus?: string }>
  >([]);
  const [savingEditSku, setSavingEditSku] = useState(false);

  const [deleteSkuTargets, setDeleteSkuTargets] = useState<
    Array<ProductDTO & { lockedCount: number; voidCount: number }> | null
  >(null);
  const [deleteSkuMode, setDeleteSkuMode] = useState<'single' | 'batch'>('single');
  const [deletingSkus, setDeletingSkus] = useState(false);
  const [deleteSkuError, setDeleteSkuError] = useState<string | null>(null);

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
  const [revealingKeyIds, setRevealingKeyIds] = useState<Record<number, boolean>>({});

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
        if (tab === 'inventory') await Promise.all([loadAllProducts(), loadRestockEmailSettings()]);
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
    loadRestockEmailSettings,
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
      showNotice('ok', res.message);
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '保存管理员通知邮箱失败');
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
      showNotice('ok', res.message);
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '清空管理员通知邮箱失败');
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
      showNotice('ok', res.message);
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '发送测试补货提醒邮件失败');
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
      const isAccountType = newSkuForm.productType === 'account';
      const initialStockCount = isAccountType
        ? manualLines.length
        : Math.floor(Number(newSkuForm.initialStockCount || 0));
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
        productType: newSkuForm.productType,
        initialStockCount: manualLines.length > 0 ? manualLines.length : initialStockCount,
        ...(manualLines.length > 0 ? { initialKeys: manualLines } : {}),
      });
      setNewSkuForm({
        productType: newSkuForm.productType,
        skuCode: '',
        name: '',
        category: '',
        priceYuan: '',
        initialStockCount: '0',
        initialKeysText: '',
        maxPerOrder: '10',
        status: 'active',
        description: '',
        deliveryNote: isAccountType
          ? '支付宝付款成功后系统实时自动发放成品号账号密码，请妥善保存。'
          : '支付宝付款成功后系统实时自动发放卡密。',
      });
      showNotice(
        'ok',
        res.product.generatedKeyCount > 0
          ? `新${isAccountType ? '成品号' : '卡密'}商品 ${res.product.skuCode} 创建成功！已同步写入 ${res.product.generatedKeyCount} ${isAccountType ? '个加密成品号账号密码' : '张加密卡密'}（批次 ${res.product.batchNo}），当前余额 ${res.product.stockCount} ${isAccountType ? '个' : '张'}并已推送前台。`
          : `新${isAccountType ? '成品号' : '卡密'}商品 ${res.product.skuCode} 创建成功（当前初始余额 0 ${isAccountType ? '个' : '张'}），已同步布隆过滤器与前台目录。`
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

  useEffect(() => {
    if (!editingProduct) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingEditSku) {
        setEditingProduct(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingProduct, savingEditSku]);

  const openEditProductModal = (
    product: ProductDTO & { lockedCount: number; voidCount: number }
  ) => {
    setEditingProduct(product);
    setEditSkuForm({
      productType: product.productType === 'account' ? 'account' : 'card_key',
      skuCode: product.skuCode,
      name: product.name,
      category: product.category,
      priceYuan: (product.priceCents / 100).toFixed(2),
      appendKeysText: '',
      maxPerOrder: String(product.maxPerOrder),
      status: product.status,
      description: product.description,
      deliveryNote: product.deliveryNote,
    });
    setEditSkuError(null);
    setEditDbDuplicateKeys([]);
  };

  const handleSaveEditProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct || savingEditSku) return;
    setEditSkuError(null);
    setEditDbDuplicateKeys([]);

    const itemLabel = editSkuForm.productType === 'account' ? '成品号账号密码' : '卡密';

    const nextSkuCode = editSkuForm.skuCode.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,64}$/.test(nextSkuCode)) {
      setEditSkuError('SKU 编码须为 2~64 位，仅支持字母、数字、下划线和短横线');
      return;
    }

    const nextName = editSkuForm.name.trim();
    if (nextName.length < 2 || nextName.length > 160) {
      setEditSkuError('商品名称长度须为 2~160 个字符');
      return;
    }

    const nextCategory = editSkuForm.category.trim();
    if (nextCategory.length < 1 || nextCategory.length > 64) {
      setEditSkuError('商品分类长度须为 1~64 个字符');
      return;
    }

    const nextPriceCents = Math.round(Number(editSkuForm.priceYuan) * 100);
    if (!Number.isFinite(nextPriceCents) || nextPriceCents < 1 || nextPriceCents > 10_000_000) {
      setEditSkuError('请输入有效的单价（0.01 ~ 100000.00 元）');
      return;
    }

    const nextMaxPerOrder = Number(editSkuForm.maxPerOrder);
    if (!Number.isInteger(nextMaxPerOrder) || nextMaxPerOrder < 1 || nextMaxPerOrder > 500) {
      setEditSkuError('单笔限购须为 1 ~ 500 的整数');
      return;
    }

    const nextDescription = editSkuForm.description.trim();
    if (nextDescription.length > 500) {
      setEditSkuError('商品简介说明最多 500 个字符');
      return;
    }

    const nextDeliveryNote = editSkuForm.deliveryNote.trim();
    if (nextDeliveryNote.length > 300) {
      setEditSkuError('发货提示文案最多 300 个字符');
      return;
    }

    const parsedAppend = parseAppendKeysInput(editSkuForm.appendKeysText);
    if (parsedAppend.totalLines > 5000) {
      setEditSkuError('单次编辑最多直接追加 5000 条记录，更多请使用 Excel 批量上传');
      return;
    }
    if (parsedAppend.invalidLines.length > 0) {
      const firstInvalid = parsedAppend.invalidLines[0];
      setEditSkuError(
        `第 ${firstInvalid.line} 行${itemLabel}格式非法（长度需为 4~256 位且不含控制字符）：${firstInvalid.key}`
      );
      return;
    }
    if (parsedAppend.duplicates.length > 0) {
      const preview = parsedAppend.duplicates
        .slice(0, 8)
        .map((d) => `${d.key}（第 ${d.lines.join('、')} 行）`)
        .join('；');
      const more =
        parsedAppend.duplicates.length > 8 ? ` 等共 ${parsedAppend.duplicates.length} 项` : '';
      setEditSkuError(`检测到重复${itemLabel}，请去重后再提交：${preview}${more}`);
      return;
    }

    const payload: Partial<{
      skuCode: string;
      name: string;
      category: string;
      description: string;
      deliveryNote: string;
      priceCents: number;
      maxPerOrder: number;
      status: ProductStatus;
      productType: ProductType;
      appendKeys: string[];
    }> = {};

    if (nextSkuCode !== editingProduct.skuCode) payload.skuCode = nextSkuCode;
    if (nextName !== editingProduct.name) payload.name = nextName;
    if (nextCategory !== editingProduct.category) payload.category = nextCategory;
    if (nextDescription !== editingProduct.description) payload.description = nextDescription;
    if (nextDeliveryNote !== editingProduct.deliveryNote) payload.deliveryNote = nextDeliveryNote;
    if (nextPriceCents !== editingProduct.priceCents) payload.priceCents = nextPriceCents;
    if (nextMaxPerOrder !== editingProduct.maxPerOrder) payload.maxPerOrder = nextMaxPerOrder;
    if (editSkuForm.status !== editingProduct.status) payload.status = editSkuForm.status;
    if (editSkuForm.productType !== editingProduct.productType) {
      payload.productType = editSkuForm.productType;
    }
    if (parsedAppend.uniqueKeys.length > 0) {
      payload.appendKeys = parsedAppend.uniqueKeys;
    }

    if (Object.keys(payload).length === 0) {
      setEditSkuError(`未检测到商品属性变更或追加${itemLabel}，如需关闭请点击取消`);
      return;
    }

    setSavingEditSku(true);
    try {
      const res = await api.updateAdminProduct(editingProduct.id, payload);
      const unit = res.product.productType === 'account' ? '个' : '张';
      const adj = res.stockAdjustment;
      let noticeText = `商品 ${res.product.skuCode}（${res.product.name}）属性已更新，并已实时同步前台目录。`;
      if (adj && adj.addedCount > 0) {
        noticeText = `商品 ${res.product.skuCode}（${res.product.name}）已更新，成功追加 ${adj.addedCount} ${unit}${res.product.productType === 'account' ? '成品号账号密码' : '加密卡密'}（当前可售 ${adj.newStockCount} ${unit}${adj.batchNo ? `，批次 ${adj.batchNo}` : ''}），并已实时同步前台目录。`;
      }
      setEditingProduct(null);
      setEditSkuError(null);
      setEditDbDuplicateKeys([]);
      showNotice('ok', noticeText);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      if (err instanceof ApiError) {
        setEditSkuError(err.message);
        const dupInDb = err.meta?.duplicateInDb;
        if (Array.isArray(dupInDb) && dupInDb.length > 0) {
          setEditDbDuplicateKeys(
            dupInDb
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              .map((item) => ({
                key: String(item.key ?? ''),
                line: typeof item.line === 'number' ? item.line : undefined,
                existingSkuCode:
                  typeof item.existingSkuCode === 'string' ? item.existingSkuCode : null,
                existingStatus:
                  typeof item.existingStatus === 'string' ? item.existingStatus : undefined,
              }))
              .filter((item) => item.key.length > 0)
          );
        } else if (Array.isArray(err.meta?.duplicateKeys)) {
          setEditDbDuplicateKeys(
            (err.meta.duplicateKeys as unknown[])
              .map((k) => ({ key: String(k ?? '') }))
              .filter((item) => item.key.length > 0)
          );
        }
      } else {
        setEditSkuError('保存商品修改失败');
      }
    } finally {
      setSavingEditSku(false);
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

  useEffect(() => {
    if (!deleteSkuTargets) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingSkus) {
        setDeleteSkuTargets(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteSkuTargets, deletingSkus]);

  const openSingleDeleteModal = (
    product: ProductDTO & { lockedCount: number; voidCount: number }
  ) => {
    setDeleteSkuMode('single');
    setDeleteSkuTargets([product]);
    setDeleteSkuError(null);
  };

  const openBatchDeleteModal = () => {
    if (selectedSkuIds.length === 0) {
      showNotice('error', '请先勾选至少一个要删除的商品 SKU');
      return;
    }
    const productMap = new Map<number, ProductDTO & { lockedCount: number; voidCount: number }>();
    for (const p of allProducts) productMap.set(p.id, p);
    for (const p of skuPageData.products) productMap.set(p.id, p);

    const targets = selectedSkuIds
      .map((id) => productMap.get(id))
      .filter((p): p is ProductDTO & { lockedCount: number; voidCount: number } => Boolean(p));

    if (targets.length === 0) {
      showNotice('error', '未找到已勾选的商品记录，请刷新后重试');
      return;
    }

    setDeleteSkuMode('batch');
    setDeleteSkuTargets(targets);
    setDeleteSkuError(null);
  };

  const handleConfirmDeleteSkus = async () => {
    if (!deleteSkuTargets || deleteSkuTargets.length === 0 || deletingSkus) return;
    setDeletingSkus(true);
    setDeleteSkuError(null);
    try {
      const res =
        deleteSkuMode === 'single' && deleteSkuTargets.length === 1
          ? await api.deleteAdminProduct(deleteSkuTargets[0].id)
          : await api.batchDeleteAdminProducts(deleteSkuTargets.map((p) => p.id));

      const deletedCodes = res.deletedProducts.map((p) => p.skuCode).join('、');
      const skippedText =
        res.skippedProtected.length > 0
          ? `；已自动保护并跳过 ${res.skippedProtected.length} 个存在历史订单或受保护库存的 SKU（${res.skippedProtected
              .slice(0, 4)
              .map((s) => s.skuCode)
              .join('、')}${res.skippedProtected.length > 4 ? ' 等' : ''}，建议改为下架）`
          : '';
      const keysText =
        res.removedKeysCount > 0 ? `，同步清理 ${res.removedKeysCount} 条未售/作废库存` : '';

      showNotice(
        'ok',
        `已成功删除 ${res.deletedCount} 个商品 SKU（${deletedCodes}）${keysText}${skippedText}，前台目录已实时同步。`
      );

      const deletedIdSet = new Set(res.deletedProducts.map((p) => p.id));
      const remainingOnPage = skuPageData.products.filter((p) => !deletedIdSet.has(p.id)).length;
      if (remainingOnPage === 0 && skuPage > 1) {
        setSkuPage((prev) => Math.max(1, prev - 1));
      }

      setSelectedSkuIds((prev) => prev.filter((id) => !deletedIdSet.has(id)));
      setDeleteSkuTargets(null);
      setDeleteSkuError(null);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      setDeleteSkuError(err instanceof ApiError ? err.message : '删除商品 SKU 失败，请稍后重试');
    } finally {
      setDeletingSkus(false);
    }
  };

  const handleSetTargetsInactiveInstead = async () => {
    if (!deleteSkuTargets || deleteSkuTargets.length === 0 || deletingSkus) return;
    setDeletingSkus(true);
    setDeleteSkuError(null);
    try {
      const ids = deleteSkuTargets.map((p) => p.id);
      const res = await api.batchConfigureProducts({
        productIds: ids,
        status: 'inactive',
      });
      showNotice(
        'ok',
        `已将 ${res.updatedCount} 个受保护商品 SKU 切换为「已下架」，前台已隐藏且历史订单审计完整保留。`
      );
      setSelectedSkuIds((prev) => prev.filter((id) => !ids.includes(id)));
      setDeleteSkuTargets(null);
      setDeleteSkuError(null);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      setDeleteSkuError(err instanceof ApiError ? err.message : '切换商品下架状态失败');
    } finally {
      setDeletingSkus(false);
    }
  };

  useEffect(() => {
    if (tab !== 'inventory' || inventorySubTab !== 'keys') {
      setRevealedMap({});
    }
  }, [tab, inventorySubTab]);

  const handleToggleRevealKey = async (id: number) => {
    if (revealingKeyIds[id]) return;

    if (revealedMap[id] !== undefined) {
      setRevealedMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }

    setRevealingKeyIds((prev) => ({ ...prev, [id]: true }));
    try {
      const res = await api.revealAdminKey(id);
      setRevealedMap((prev) => ({ ...prev, [id]: res.keyCode }));
    } catch (err) {
      showNotice('error', err instanceof ApiError ? err.message : '读取明文失败');
    } finally {
      setRevealingKeyIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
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
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                {/* 1. Buyer order delivery SMTP test */}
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
                      SMTP 发信服务状态（买家发卡凭证 &amp; 管理员新订单付款通知 &amp; 售罄补货告警共用）
                    </div>
                    {!emailStatus
                      ? '正在读取 SMTP 邮件服务运行状态...'
                      : emailStatus.configured
                        ? 'SMTP 已就绪：买家支付并自动发货后会向买家发送卡密凭证邮件，同时向下方管理员邮箱发送新订单付款成功通知；任意在售商品售罄时自动发送补货提醒（失败自动重试）。'
                        : (emailStatus.missingMessage ??
                          '尚未配置 SMTP 参数。请在项目根目录 .env 中设置 SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASS 后重启后端。')}
                  </div>
                  <form
                    onSubmit={(e) => void handleSendTestEmail(e)}
                    className="kv-admin-toolbar"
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
                    以下管理员邮箱同时用于两类自动提醒：① <strong>用户下单付款成功</strong>后即时发送含订单号、买家信息、实付金额与剩余库存的成交通知；② 任意在售商品库存清零（可用余额变为 <strong>0 张/个</strong>）时发送售罄补货告警（同一售罄周期内每个商品仅发送一次，补货后自动重新开启监控）。支持填写单个邮箱或用英文逗号分隔的多个邮箱（最多 5 个）。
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
                        当前生效邮箱：<strong style={{ color: 'var(--kv-ink)' }}>{restockSettings.recipientEmail}</strong>
                        {restockSettings.updatedAt && (
                          <>
                            {' '}· 最近更新：{restockSettings.updatedBy || 'admin'} @ {formatTime(restockSettings.updatedAt)}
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
          <div
            className="kv-pin"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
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
                <span>新增卡密 / 成品号 SKU</span>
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

            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm"
              style={{ maxWidth: '100%' }}
              onClick={() => {
                setTab('orders');
                setOrdersSubTab('email');
              }}
              title="点击手动设置管理员通知邮箱（新订单付款成功 & 商品售罄补货共用）"
            >
              <span
                className={`kv-led ${restockSettings?.enabled ? 'kv-led-ok' : 'kv-led-warn'}`}
                aria-hidden="true"
              />
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: 280,
                }}
              >
                {restockSettings?.enabled
                  ? `管理员通知邮箱：${restockSettings.recipientEmail}`
                  : '管理员通知邮箱：未设置 · 去设置'}
              </span>
            </button>
          </div>

          {/* SUB-PAGE 1: Batch Configure Products + Server Pagination */}
          {inventorySubTab === 'skus' && (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">
                  商品 SKU 规格管理与批量配置（共 {skuPageData.total} 项 · 已勾选 {selectedSkuIds.length} 项）
                </span>
                <div className="kv-admin-toolbar">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setSkuPage(1);
                      setSelectedSkuIds([]);
                      setSkuSearch(skuSearchInput.trim());
                    }}
                    className="kv-admin-toolbar-group"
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

              <div className="kv-pin kv-batch-bar">
                <span style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)' }}>
                  勾选下方商品后可一键批量调整上架状态、分类、单价、限购或批量删除：
                </span>
                <div className="kv-batch-controls">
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
                  <button
                    type="button"
                    className="kv-btn kv-btn-danger kv-btn-sm"
                    disabled={selectedSkuIds.length === 0}
                    onClick={openBatchDeleteModal}
                  >
                    {selectedSkuIds.length > 0 ? `批量删除 (${selectedSkuIds.length})` : '批量删除'}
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
                            <div style={{ fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span>{p.name}</span>
                              {p.productType === 'account' && (
                                <span className="kv-account-pill">成品号</span>
                              )}
                            </div>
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
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'nowrap' }}>
                              <button
                                type="button"
                                className="kv-btn kv-btn-subtle kv-btn-sm"
                                onClick={() => openEditProductModal(p)}
                              >
                                编辑
                              </button>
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
                                {p.productType === 'account' ? '查看账号' : '查看卡密'}
                              </button>
                              <button
                                type="button"
                                className="kv-btn kv-btn-danger kv-btn-sm"
                                onClick={() => openSingleDeleteModal(p)}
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

          {/* SUB-PAGE 2: Create New SKU (Card Key or Finished Account) */}
          {inventorySubTab === 'create' && (() => {
            const isAccount = newSkuForm.productType === 'account';
            const enteredCount = newSkuForm.initialKeysText
              .split(/\r?\n/)
              .filter((l) => l.trim().length > 0).length;
            const unitLabel = isAccount ? '个' : '张';
            const defaultCardNote = '支付宝付款成功后系统实时自动发放卡密。';
            const defaultAccountNote = '支付宝付款成功后系统实时自动发放成品号账号密码，请妥善保存。';

            return (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">新增卡密 / 成品号 SKU 与初始库存配置</span>
                <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                  {isAccount ? 'CREATE FINISHED ACCOUNT SKU' : 'CREATE CARD-KEY SKU'}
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
                    <label className="kv-label" htmlFor="new-sku-type">
                      商品类型（卡密 / 成品号）
                    </label>
                    <select
                      id="new-sku-type"
                      className="kv-select"
                      value={newSkuForm.productType}
                      onChange={(e) => {
                        const nextType = e.target.value as 'card_key' | 'account';
                        setNewSkuForm((prev) => ({
                          ...prev,
                          productType: nextType,
                          initialStockCount: nextType === 'account' ? '0' : prev.initialStockCount,
                          deliveryNote:
                            prev.deliveryNote === defaultCardNote ||
                            prev.deliveryNote === defaultAccountNote
                              ? nextType === 'account'
                                ? defaultAccountNote
                                : defaultCardNote
                              : prev.deliveryNote,
                        }));
                      }}
                    >
                      <option value="card_key">卡密商品（自动发卡密）</option>
                      <option value="account">成品号商品（自动发账号密码）</option>
                    </select>
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-code">
                      SKU 编码（唯一标识）
                    </label>
                    <input
                      id="new-sku-code"
                      className="kv-input mono"
                      required
                      placeholder={isAccount ? '例如：GEMINI-ACC-PRO' : '例如：PRO-MONTH-30'}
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
                      placeholder={isAccount ? '输入成品号商品名称' : '输入卡密商品名称'}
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
                      placeholder={isAccount ? '例如：成品账号 / AI 成品号' : '例如：软件授权 / 算力服务'}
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
                      {isAccount
                        ? '初始成品号余额（个，按下方录入行数自动统计）'
                        : '初始卡密余额（张，0–5000）'}
                    </label>
                    <input
                      id="new-sku-balance"
                      className="kv-input mono"
                      type="number"
                      min="0"
                      max="5000"
                      required
                      disabled={isAccount || enteredCount > 0}
                      placeholder={isAccount ? '由下方成品号账号密码行数自动计算' : '输入初始库存数量，如 20'}
                      value={
                        isAccount || enteredCount > 0
                          ? String(enteredCount)
                          : newSkuForm.initialStockCount
                      }
                      onChange={(e) =>
                        setNewSkuForm({ ...newSkuForm, initialStockCount: e.target.value })
                      }
                    />
                  </div>
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="new-sku-max">
                      单笔限购（{unitLabel}）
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
                      placeholder={
                        isAccount
                          ? '简要说明成品号权益、登录地区与售后质保说明'
                          : '简要说明适用范围与有效期'
                      }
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
                    {isAccount
                      ? '成品号账号密码（每行一个成品号，如 账号----密码 或 账号:密码；AES-256-GCM 加密托管，留空则初始库存为 0）'
                      : '自定义初始卡密明细（可选，每行一条；留空则按上方「初始卡密余额」自动生成 AES-256-GCM 加密卡密入池）'}
                  </label>
                  <textarea
                    id="new-sku-keys"
                    className="kv-textarea mono"
                    rows={4}
                    placeholder={
                      isAccount
                        ? '每行输入一个成品号账号密码（支持 账号----密码 / 账号:密码 / 账号 密码 辅助邮箱），例如：\naccount01@example.com----Pass123456\naccount02@example.com----Pass654321'
                        : '可选：直接粘贴现成卡密，每行一条，例如：\nPRO30-8A2F-91BC-0001\nPRO30-8A2F-91BC-0002'
                    }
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
                    {isAccount
                      ? enteredCount > 0
                        ? `已录入 ${enteredCount} 个成品号账号密码，提交后将加密写入库存池并作为商品初始可售余额。`
                        : '当前未录入成品号账号密码（初始余额为 0 个），创建后可随时在「Excel 批量上传中心」导入补货。'
                      : enteredCount > 0
                        ? `已检测到 ${enteredCount} 条自定义卡密，提交后将以该数量作为商品初始可售余额。`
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
                      {creatingSku
                        ? '正在事务建档入库...'
                        : isAccount
                          ? '创建成品号 SKU 并入库'
                          : '创建卡密 SKU 并写入余额'}
                    </button>
                  </div>
                </div>
              </form>
            </section>
            );
          })()}

          {/* SUB-PAGE 3: Card-Key Pool Table with Fuzzy SKU Search & Server Pagination */}
          {inventorySubTab === 'keys' && (
            <section className="kv-panel kv-scroll-panel">
              <div className="kv-panel-head">
                <span className="kv-panel-title">卡密库存明细池（共 {keysData.total} 张）</span>
                <div className="kv-admin-toolbar">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setKeyPage(1);
                      setSelectedKeyIds([]);
                      setKeySkuSearch(keySkuSearchInput.trim());
                    }}
                    className="kv-admin-toolbar-group"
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
                              {(() => {
                                const isRevealed = revealedMap[k.id] !== undefined;
                                const isLoading = Boolean(revealingKeyIds[k.id]);
                                return (
                                  <button
                                    type="button"
                                    className={`kv-btn kv-btn-sm ${
                                      isRevealed ? 'kv-btn-primary' : 'kv-btn-subtle'
                                    }`}
                                    aria-pressed={isRevealed}
                                    disabled={isLoading}
                                    title={
                                      isRevealed
                                        ? '再次单击隐藏明文并恢复加密脱敏显示'
                                        : '单击解密查看明文并记录审计日志'
                                    }
                                    onClick={() => void handleToggleRevealKey(k.id)}
                                  >
                                    {isLoading
                                      ? '解密中...'
                                      : isRevealed
                                        ? '恢复加密'
                                        : '审计解密'}
                                  </button>
                                );
                              })()}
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
          <div className="kv-segment-bar is-two-col" role="tablist" aria-label="Excel 批量上传子页面">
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
              <div className="kv-excel-selects">
                <div className="kv-field kv-excel-select-field">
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
                  <div className="kv-field kv-excel-select-field">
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

      {/* Product SKU Edit Modal */}
      {editingProduct && (() => {
        const isEditAccount = editSkuForm.productType === 'account';
        const editUnit = isEditAccount ? '个' : '张';
        const editItemLabel = isEditAccount ? '成品号账号密码' : '卡密';
        const defaultCardNote = '支付宝付款成功后系统实时自动发放卡密。';
        const defaultAccountNote = '支付宝付款成功后系统实时自动发放成品号账号密码，请妥善保存。';
        const skuChanged = editSkuForm.skuCode.trim().toUpperCase() !== editingProduct.skuCode;
        const parsedAppend = parseAppendKeysInput(editSkuForm.appendKeysText);
        const computedStockCount = editingProduct.stockCount + parsedAppend.uniqueKeys.length;
        const hasInputDuplicates = parsedAppend.duplicates.length > 0;
        const hasDbDuplicates = editDbDuplicateKeys.length > 0;

        const handleDeduplicateInputKeys = () => {
          setEditSkuForm((prev) => ({
            ...prev,
            appendKeysText: parsedAppend.uniqueKeys.join('\n'),
          }));
          setEditSkuError(null);
        };

        const handleRemoveDbDuplicateKeys = () => {
          const dupSet = new Set(editDbDuplicateKeys.map((d) => d.key));
          const remaining = parsedAppend.uniqueKeys.filter((k) => !dupSet.has(k));
          setEditSkuForm((prev) => ({
            ...prev,
            appendKeysText: remaining.join('\n'),
          }));
          setEditDbDuplicateKeys([]);
          setEditSkuError(null);
        };

        return (
          <div
            className="kv-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="编辑商品属性"
            onClick={(e) => {
              if (e.target === e.currentTarget && !savingEditSku) {
                setEditingProduct(null);
              }
            }}
          >
            <div className="kv-modal" style={{ maxWidth: 660 }}>
              <div className="kv-panel-head">
                <span className="kv-panel-title">
                  编辑商品属性 · <span className="mono">{editingProduct.skuCode}</span>
                </span>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  disabled={savingEditSku}
                  onClick={() => setEditingProduct(null)}
                >
                  关闭
                </button>
              </div>
              <form
                onSubmit={handleSaveEditProduct}
                className="kv-panel-body"
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
              >
                <div
                  style={{
                    border: '1px solid var(--kv-border)',
                    borderRadius: 'var(--kv-radius-control)',
                    padding: '10px 12px',
                    background: 'var(--kv-ground)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
                      gap: 8,
                      fontSize: 12.5,
                    }}
                  >
                    <div>
                      <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                        可售余额
                      </span>
                      <span
                        className="mono"
                        style={{
                          fontWeight: 600,
                          color:
                            editingProduct.stockCount === 0
                              ? 'var(--kv-led-off)'
                              : 'var(--kv-led-ok)',
                        }}
                      >
                        {editingProduct.stockCount} {editUnit}
                      </span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                        锁库中
                      </span>
                      <span className="mono">{editingProduct.lockedCount} {editUnit}</span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                        累计已售
                      </span>
                      <span className="mono">{editingProduct.soldCount} {editUnit}</span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                        已作废
                      </span>
                      <span className="mono">{editingProduct.voidCount} {editUnit}</span>
                    </div>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
                    可售库存数量不可直接手动修改，仅根据下方「追加{editItemLabel}」自动识别数量并完成输入与库内双重去重后累加；如需作废现有库存请前往「查看{isEditAccount ? '账号' : '卡密'}」。
                  </div>
                </div>

                {editSkuError && <div className="kv-alert kv-alert-error">{editSkuError}</div>}

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: 12,
                  }}
                >
                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-type">
                      商品类型（卡密 / 成品号）
                    </label>
                    <select
                      id="edit-sku-type"
                      className="kv-select"
                      value={editSkuForm.productType}
                      onChange={(e) => {
                        const nextType = e.target.value as ProductType;
                        setEditSkuForm((prev) => ({
                          ...prev,
                          productType: nextType,
                          deliveryNote:
                            prev.deliveryNote === defaultCardNote ||
                            prev.deliveryNote === defaultAccountNote
                              ? nextType === 'account'
                                ? defaultAccountNote
                                : defaultCardNote
                              : prev.deliveryNote,
                        }));
                      }}
                    >
                      <option value="card_key">卡密商品（自动发卡密）</option>
                      <option value="account">成品号商品（自动发账号密码）</option>
                    </select>
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-code">
                      SKU 编码（唯一标识）
                    </label>
                    <input
                      id="edit-sku-code"
                      className="kv-input mono"
                      required
                      maxLength={64}
                      value={editSkuForm.skuCode}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({ ...prev, skuCode: e.target.value }))
                      }
                    />
                    {skuChanged && (
                      <span style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)', marginTop: 2 }}>
                        修改 SKU 编码仅影响新订单与目录检索，不影响历史订单快照
                      </span>
                    )}
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-name">
                      商品名称
                    </label>
                    <input
                      id="edit-sku-name"
                      className="kv-input"
                      required
                      maxLength={160}
                      value={editSkuForm.name}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({ ...prev, name: e.target.value }))
                      }
                    />
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-cat">
                      商品分类
                    </label>
                    <input
                      id="edit-sku-cat"
                      className="kv-input"
                      required
                      maxLength={64}
                      value={editSkuForm.category}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({ ...prev, category: e.target.value }))
                      }
                    />
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-price">
                      单价（元）
                    </label>
                    <input
                      id="edit-sku-price"
                      className="kv-input mono"
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={editSkuForm.priceYuan}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({ ...prev, priceYuan: e.target.value }))
                      }
                    />
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-stock">
                      可售库存数量（{editUnit} · 自动识别，不可手改）
                    </label>
                    <input
                      id="edit-sku-stock"
                      className="kv-input mono"
                      type="number"
                      readOnly
                      disabled
                      value={String(computedStockCount)}
                      style={{ cursor: 'not-allowed', opacity: 0.85 }}
                    />
                    {hasInputDuplicates ? (
                      <span style={{ fontSize: 11.5, color: 'var(--kv-led-off)', marginTop: 2 }}>
                        输入 {parsedAppend.totalLines} 行，去重后 {parsedAppend.uniqueKeys.length}{' '}
                        {editUnit}，存在 {parsedAppend.duplicates.length} 项重复需先处理
                      </span>
                    ) : parsedAppend.uniqueKeys.length > 0 ? (
                      <span style={{ fontSize: 11.5, color: 'var(--kv-led-ok)', marginTop: 2 }}>
                        已动态识别 +{parsedAppend.uniqueKeys.length} {editUnit}（原{' '}
                        {editingProduct.stockCount} → 保存后 {computedStockCount} {editUnit}）
                      </span>
                    ) : (
                      <span style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)', marginTop: 2 }}>
                        在下方追加{editItemLabel}明细后自动动态累加
                      </span>
                    )}
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-max">
                      单笔限购（{editUnit}）
                    </label>
                    <input
                      id="edit-sku-max"
                      className="kv-input mono"
                      type="number"
                      min="1"
                      max="500"
                      required
                      value={editSkuForm.maxPerOrder}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({ ...prev, maxPerOrder: e.target.value }))
                      }
                    />
                  </div>

                  <div className="kv-field">
                    <label className="kv-label" htmlFor="edit-sku-status">
                      上架状态
                    </label>
                    <select
                      id="edit-sku-status"
                      className="kv-select"
                      value={editSkuForm.status}
                      onChange={(e) =>
                        setEditSkuForm((prev) => ({
                          ...prev,
                          status: e.target.value as ProductStatus,
                        }))
                      }
                    >
                      <option value="active">在售（前台可见）</option>
                      <option value="inactive">已下架（仅后台可见）</option>
                    </select>
                  </div>
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="edit-sku-desc">
                    商品简介说明
                  </label>
                  <textarea
                    id="edit-sku-desc"
                    className="kv-textarea"
                    rows={2}
                    maxLength={500}
                    placeholder={
                      isEditAccount
                        ? '简要说明成品号权益、登录地区与售后质保说明'
                        : '简要说明适用范围与有效期'
                    }
                    value={editSkuForm.description}
                    onChange={(e) =>
                      setEditSkuForm((prev) => ({ ...prev, description: e.target.value }))
                    }
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="edit-sku-delivery">
                    发货提示文案
                  </label>
                  <input
                    id="edit-sku-delivery"
                    className="kv-input"
                    maxLength={300}
                    value={editSkuForm.deliveryNote}
                    onChange={(e) =>
                      setEditSkuForm((prev) => ({ ...prev, deliveryNote: e.target.value }))
                    }
                  />
                </div>

                <div className="kv-field">
                  <label className="kv-label" htmlFor="edit-sku-append-keys">
                    {isEditAccount
                      ? '追加成品号账号密码（可选，每行一个，如 账号----密码；自动统计数量并做重复校验）'
                      : '追加自定义卡密明细（可选，每行一条；自动动态识别库存增量并做输入与库内双重去重校验）'}
                  </label>
                  <textarea
                    id="edit-sku-append-keys"
                    className="kv-textarea mono"
                    rows={4}
                    placeholder={
                      isEditAccount
                        ? '每行输入一个新增成品号账号密码，例如：\naccount03@example.com----Pass123456\naccount04@example.com----Pass654321'
                        : '粘贴需追加的自定义卡密，每行一条，例如：\nPRO30-8A2F-91BC-0001\nPRO30-8A2F-91BC-0002'
                    }
                    value={editSkuForm.appendKeysText}
                    onChange={(e) => {
                      const nextText = e.target.value;
                      setEditSkuForm((prev) => ({ ...prev, appendKeysText: nextText }));
                      if (editDbDuplicateKeys.length > 0) setEditDbDuplicateKeys([]);
                      if (editSkuError) setEditSkuError(null);
                    }}
                  />

                  {hasInputDuplicates && (
                    <div
                      className="kv-alert kv-alert-error"
                      style={{
                        marginTop: 8,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <strong style={{ fontWeight: 600 }}>
                          检测到输入内容中存在 {parsedAppend.duplicates.length} 项重复{editItemLabel}：
                        </strong>
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          onClick={handleDeduplicateInputKeys}
                        >
                          一键去重（保留首次）
                        </button>
                      </div>
                      <ul
                        className="mono"
                        style={{
                          margin: 0,
                          paddingLeft: 18,
                          maxHeight: 110,
                          overflowY: 'auto',
                          fontSize: 12,
                          lineHeight: 1.6,
                        }}
                      >
                        {parsedAppend.duplicates.map((dup) => (
                          <li key={dup.key} style={{ wordBreak: 'break-all' }}>
                            {dup.key}（第 {dup.lines.join('、')} 行重复）
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {hasDbDuplicates && (
                    <div
                      className="kv-alert kv-alert-error"
                      style={{
                        marginTop: 8,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <strong style={{ fontWeight: 600 }}>
                          以下 {editDbDuplicateKeys.length} 条{editItemLabel}在库内已存在，禁止重复入库：
                        </strong>
                        <button
                          type="button"
                          className="kv-btn kv-btn-subtle kv-btn-sm"
                          onClick={handleRemoveDbDuplicateKeys}
                        >
                          一键移除库内重复项
                        </button>
                      </div>
                      <ul
                        className="mono"
                        style={{
                          margin: 0,
                          paddingLeft: 18,
                          maxHeight: 120,
                          overflowY: 'auto',
                          fontSize: 12,
                          lineHeight: 1.6,
                        }}
                      >
                        {editDbDuplicateKeys.map((dup, idx) => (
                          <li key={`${dup.key}-${idx}`} style={{ wordBreak: 'break-all' }}>
                            {dup.key}
                            {dup.existingSkuCode ? `（库内 SKU：${dup.existingSkuCode}` : ''}
                            {dup.existingStatus
                              ? `${dup.existingSkuCode ? ' · ' : '（'}${cardKeyStatusLabel(dup.existingStatus as CardKeyAdminDTO['status'])}）`
                              : dup.existingSkuCode
                                ? '）'
                                : ''}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: 10,
                    paddingTop: 4,
                  }}
                >
                  <button
                    type="button"
                    className="kv-btn kv-btn-subtle"
                    disabled={savingEditSku}
                    onClick={() => setEditingProduct(null)}
                  >
                    取消
                  </button>
                  <button type="submit" className="kv-btn kv-btn-primary" disabled={savingEditSku}>
                    {savingEditSku ? '正在保存修改...' : '保存商品修改'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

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
                <div className="kv-alert kv-alert-ok">
                  该订单已全额退款成功，无需重复发起退款。
                </div>
              ) : (
                <form onSubmit={handleSubmitRefund} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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

      {deleteSkuTargets && deleteSkuTargets.length > 0 && (() => {
        const hasLikelyProtected = deleteSkuTargets.some(
          (p) => p.soldCount > 0 || p.lockedCount > 0
        );
        const totalRemovableKeys = deleteSkuTargets.reduce(
          (sum, p) => sum + p.stockCount + p.voidCount,
          0
        );
        return (
          <div
            className="kv-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={deleteSkuMode === 'single' ? '确认删除商品 SKU' : '确认批量删除商品 SKU'}
            onClick={(e) => {
              if (e.target === e.currentTarget && !deletingSkus) {
                setDeleteSkuTargets(null);
              }
            }}
          >
            <div className="kv-modal" style={{ maxWidth: 520 }}>
              <div className="kv-panel-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="kv-led kv-led-off" aria-hidden="true" />
                  <span className="kv-panel-title">
                    {deleteSkuMode === 'single'
                      ? '确认删除商品 SKU'
                      : `确认批量删除 ${deleteSkuTargets.length} 个商品 SKU`}
                  </span>
                </div>
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  disabled={deletingSkus}
                  onClick={() => setDeleteSkuTargets(null)}
                >
                  关闭
                </button>
              </div>

              <div
                className="kv-panel-body"
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
              >
                <div className="kv-alert kv-alert-warn">
                  此操作不可撤销：删除商品 SKU 时，将同步清除其名下所有<strong>未售 / 已作废</strong>库存
                  {totalRemovableKeys > 0 ? `（预计约 ${totalRemovableKeys} 条）` : ''}
                  ；若商品存在历史订单、待支付锁库中或已售库存，系统会自动拦截保护（建议改用「下架」）。
                </div>

                <div
                  style={{
                    border: '1px solid var(--kv-border-subtle)',
                    borderRadius: 'var(--kv-radius-control)',
                    background: 'var(--kv-surface-subtle)',
                    maxHeight: 220,
                    overflowY: 'auto',
                  }}
                >
                  {deleteSkuTargets.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        padding: '10px 12px',
                        borderBottom: '1px solid var(--kv-border-subtle)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {item.skuCode}
                        </div>
                        <div
                          style={{
                            fontSize: 13,
                            color: 'var(--kv-ink)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {item.name}
                        </div>
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color:
                            item.soldCount > 0 || item.lockedCount > 0
                              ? 'var(--kv-led-warn)'
                              : 'var(--kv-ink-muted)',
                          textAlign: 'right',
                          flexShrink: 0,
                        }}
                      >
                        <div>
                          可售 {item.stockCount} · 作废 {item.voidCount}
                        </div>
                        <div>
                          锁库 {item.lockedCount} · 已售 {item.soldCount}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {hasLikelyProtected && !deleteSkuError && (
                  <div className="kv-alert kv-alert-error">
                    检测到所选商品中包含「已售 &gt; 0」或「锁库中 &gt; 0」记录，物理删除时这些 SKU 会被自动拦截保护；如需直接停售，可点击下方「改为已下架」。
                  </div>
                )}

                {deleteSkuError && (
                  <div className="kv-alert kv-alert-error" role="alert">
                    {deleteSkuError}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="kv-btn kv-btn-subtle"
                    disabled={deletingSkus}
                    onClick={() => setDeleteSkuTargets(null)}
                  >
                    取消
                  </button>
                  {(hasLikelyProtected || Boolean(deleteSkuError)) && (
                    <button
                      type="button"
                      className="kv-btn kv-btn-subtle"
                      disabled={deletingSkus}
                      onClick={() => void handleSetTargetsInactiveInstead()}
                    >
                      改为已下架
                    </button>
                  )}
                  <button
                    type="button"
                    className="kv-btn kv-btn-danger"
                    disabled={deletingSkus}
                    onClick={() => void handleConfirmDeleteSkus()}
                  >
                    {deletingSkus
                      ? '正在删除...'
                      : deleteSkuMode === 'single'
                        ? '确认永久删除'
                        : `确认删除所选 ${deleteSkuTargets.length} 项`}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
