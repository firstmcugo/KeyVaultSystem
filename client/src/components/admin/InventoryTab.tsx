import { useCallback, useEffect, useState } from 'react';
import type {
  AdminRestockAlertSettingsDTO,
  CardKeyAdminDTO,
  ProductDTO,
  ProductStatus,
  ProductType,
  TierPricingRule,
} from '../../../../shared/types';
import { api, ApiError } from '../../api/client';
import { cardKeyStatusLabel, formatYuan } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';

type InventorySubTab = 'skus' | 'create' | 'keys';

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

function normalizeTierRulesForSubmit(rules: TierPricingRule[]): TierPricingRule[] {
  const map = new Map<number, number>();
  for (const r of rules) {
    const qty = Math.floor(Number(r.minQty));
    const pct = Math.floor(Number(r.discountPercent));
    if (qty >= 2 && qty <= 500 && pct >= 10 && pct <= 99) {
      map.set(qty, pct);
    }
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, 6)
    .map(([minQty, discountPercent]) => ({ minQty, discountPercent }));
}

function tierRulesEqual(a: TierPricingRule[] | undefined, b: TierPricingRule[]): boolean {
  const na = normalizeTierRulesForSubmit(a ?? []);
  const nb = normalizeTierRulesForSubmit(b);
  if (na.length !== nb.length) return false;
  return na.every((r, idx) => r.minQty === nb[idx].minQty && r.discountPercent === nb[idx].discountPercent);
}

function TierPricingEditor({
  rules,
  unitLabel,
  onChange,
}: {
  rules: TierPricingRule[];
  unitLabel: string;
  onChange: (next: TierPricingRule[]) => void;
}) {
  const addRule = () => {
    if (rules.length >= 6) return;
    const lastQty = rules.length > 0 ? rules[rules.length - 1].minQty : 1;
    const lastPct = rules.length > 0 ? rules[rules.length - 1].discountPercent : 100;
    onChange([
      ...rules,
      {
        minQty: Math.min(500, Math.max(2, lastQty + 2)),
        discountPercent: Math.max(50, Math.min(99, lastPct - 5)),
      },
    ]);
  };

  return (
    <div className="kv-tier-editor">
      <div className="kv-tier-editor-head">
        <div>
          <span className="kv-label">多件阶梯折扣配置（可选，最多 6 档）</span>
          <div style={{ fontSize: 11.5, color: 'var(--kv-ink-muted)' }}>
            如「满 3 {unitLabel} 95 折（填 95）」「满 5 {unitLabel} 90 折（填 90）」，买家选满数量自动减价
          </div>
        </div>
        <button
          type="button"
          className="kv-btn kv-btn-subtle kv-btn-sm"
          disabled={rules.length >= 6}
          onClick={addRule}
        >
          + 添加折扣档位
        </button>
      </div>

      {rules.length > 0 && (
        <div className="kv-tier-editor-rows">
          {rules.map((rule, idx) => (
            <div key={idx} className="kv-tier-editor-row">
              <span style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)' }}>满</span>
              <input
                type="number"
                className="kv-input mono"
                style={{ width: 82, height: 32 }}
                min={2}
                max={500}
                value={rule.minQty}
                onChange={(e) => {
                  const val = Math.max(2, Math.min(500, Math.floor(Number(e.target.value) || 2)));
                  onChange(rules.map((r, i) => (i === idx ? { ...r, minQty: val } : r)));
                }}
              />
              <span style={{ fontSize: 12.5, color: 'var(--kv-ink-secondary)' }}>{unitLabel}，按</span>
              <input
                type="number"
                className="kv-input mono"
                style={{ width: 82, height: 32 }}
                min={10}
                max={99}
                value={rule.discountPercent}
                onChange={(e) => {
                  const val = Math.max(10, Math.min(99, Math.floor(Number(e.target.value) || 95)));
                  onChange(rules.map((r, i) => (i === idx ? { ...r, discountPercent: val } : r)));
                }}
              />
              <span className="mono" style={{ fontSize: 12, color: 'var(--kv-accent)' }}>
                % 计价（{(rule.discountPercent / 10).toFixed(rule.discountPercent % 10 === 0 ? 0 : 1)} 折）
              </span>
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                style={{ marginLeft: 'auto' }}
                onClick={() => onChange(rules.filter((_, i) => i !== idx))}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface InventoryTabProps {
  refreshSignal: number;
  onNotice: (type: 'ok' | 'error', text: string) => void;
  onCatalogMutated: () => void;
  onOpenEmailSettings: () => void;
}

export function InventoryTab({
  refreshSignal,
  onNotice,
  onCatalogMutated,
  onOpenEmailSettings,
}: InventoryTabProps) {
  const [inventorySubTab, setInventorySubTab] = useState<InventorySubTab>('skus');
  const [restockSettings, setRestockSettings] = useState<AdminRestockAlertSettingsDTO | null>(null);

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
    tierPricing: [] as TierPricingRule[],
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
    tierPricing: [] as TierPricingRule[],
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

  const loadAllProducts = useCallback(async () => {
    const res = await api.getAdminProducts();
    setAllProducts(res.products);
  }, []);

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

  useEffect(() => {
    Promise.all([
      loadAllProducts(),
      api.getAdminRestockEmailSettings().then((r) => setRestockSettings(r.settings)).catch(() => {}),
    ]).catch((err) =>
      onNotice('error', err instanceof ApiError ? err.message : '加载商品目录失败')
    );
  }, [loadAllProducts, refreshSignal, onNotice]);

  useEffect(() => {
    loadSkuPage().catch((err) =>
      onNotice('error', err instanceof ApiError ? err.message : '加载商品 SKU 分页数据失败')
    );
  }, [loadSkuPage, refreshSignal, onNotice]);

  useEffect(() => {
    loadKeysPage().catch((err) =>
      onNotice('error', err instanceof ApiError ? err.message : '加载卡密明细池分页数据失败')
    );
  }, [loadKeysPage, refreshSignal, onNotice]);

  useEffect(() => {
    if (inventorySubTab !== 'keys') {
      setRevealedMap({});
    }
  }, [inventorySubTab]);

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

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingSku) return;
    try {
      const priceCents = Math.round(Number(newSkuForm.priceYuan) * 100);
      if (!Number.isFinite(priceCents) || priceCents <= 0) {
        onNotice('error', '请输入大于 0 的单价');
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
        onNotice('error', '初始库存余额须为 0 ~ 5000 的整数');
        return;
      }

      const normalizedTiers = normalizeTierRulesForSubmit(newSkuForm.tierPricing);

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
        tierPricing: normalizedTiers,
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
        tierPricing: [],
      });
      onNotice(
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
      onNotice('error', err instanceof ApiError ? err.message : '创建商品失败');
    } finally {
      setCreatingSku(false);
    }
  };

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
      tierPricing: [...(product.tierPricing ?? [])],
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

    const normalizedTiers = normalizeTierRulesForSubmit(editSkuForm.tierPricing);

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
      tierPricing: TierPricingRule[];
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
    if (!tierRulesEqual(editingProduct.tierPricing, normalizedTiers)) {
      payload.tierPricing = normalizedTiers;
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
      onNotice('ok', noticeText);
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
      onNotice('error', '请先勾选需要批量设置的商品 SKU');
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
        onNotice('error', '批量单价格式无效');
        return;
      }
      payload.priceCents = c;
    }
    if (batchMaxPerOrder.trim()) {
      const m = Number(batchMaxPerOrder);
      if (!Number.isInteger(m) || m < 1) {
        onNotice('error', '批量单笔限购须为正整数');
        return;
      }
      payload.maxPerOrder = m;
    }

    try {
      const res = await api.batchConfigureProducts(payload);
      onNotice('ok', `已批量更新 ${res.updatedCount} 个商品规格，并实时推送前台刷新。`);
      setSelectedSkuIds([]);
      setBatchStatus('');
      setBatchPriceYuan('');
      setBatchMaxPerOrder('');
      setBatchCategory('');
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '批量配置失败');
    }
  };

  const openSingleDeleteModal = (
    product: ProductDTO & { lockedCount: number; voidCount: number }
  ) => {
    setDeleteSkuMode('single');
    setDeleteSkuTargets([product]);
    setDeleteSkuError(null);
  };

  const openBatchDeleteModal = () => {
    if (selectedSkuIds.length === 0) {
      onNotice('error', '请先勾选至少一个要删除的商品 SKU');
      return;
    }
    const productMap = new Map<number, ProductDTO & { lockedCount: number; voidCount: number }>();
    for (const p of allProducts) productMap.set(p.id, p);
    for (const p of skuPageData.products) productMap.set(p.id, p);

    const targets = selectedSkuIds
      .map((id) => productMap.get(id))
      .filter((p): p is ProductDTO & { lockedCount: number; voidCount: number } => Boolean(p));

    if (targets.length === 0) {
      onNotice('error', '未找到已勾选的商品记录，请刷新后重试');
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

      onNotice(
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
      onNotice(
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
      onNotice('error', err instanceof ApiError ? err.message : '读取明文失败');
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
      onNotice(
        'ok',
        `已安全作废 ${res.voidedCount} 张可售卡密${res.skippedProtectedCount > 0 ? `（已自动跳过 ${res.skippedProtectedCount} 张已锁定或已售出卡密）` : ''}，前台库存已同步更新。`
      );
      setSelectedKeyIds([]);
      await loadProductsAndKeys();
      onCatalogMutated();
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '作废卡密失败');
    }
  };

  return (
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
          onClick={onOpenEmailSettings}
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
                onClick={() => void handleBatchConfigureProducts()}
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
                  <th>商品名称 / 分类 / 阶梯折</th>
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
                        <div
                          style={{
                            fontWeight: 500,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span>{p.name}</span>
                          {p.productType === 'account' && (
                            <span className="kv-account-pill">成品号</span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>{p.category}</div>
                        {p.tierPricing && p.tierPricing.length > 0 && (
                          <div className="kv-tier-pill-row" style={{ marginTop: 4 }}>
                            {p.tierPricing.map((r) => (
                              <span key={r.minQty} className="kv-tier-pill mono">
                                满{r.minQty}件{(r.discountPercent / 10).toFixed(r.discountPercent % 10 === 0 ? 0 : 1)}折
                              </span>
                            ))}
                          </div>
                        )}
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

      {/* SUB-PAGE 2: Create New SKU */}
      {inventorySubTab === 'create' &&
        (() => {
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
                onSubmit={(e) => void handleCreateProduct(e)}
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

                <TierPricingEditor
                  rules={newSkuForm.tierPricing}
                  unitLabel={unitLabel}
                  onChange={(next) => setNewSkuForm((prev) => ({ ...prev, tierPricing: next }))}
                />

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

      {/* SUB-PAGE 3: Card-Key Pool Table */}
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
                onClick={() => void handleVoidSelectedKeys()}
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
                    const isRevealed = revealedMap[k.id] !== undefined;
                    const isLoading = Boolean(revealingKeyIds[k.id]);
                    return (
                      <tr key={k.id}>
                        <td>
                          <input
                            type="checkbox"
                            disabled={k.status !== 'available'}
                            checked={selectedKeyIds.includes(k.id)}
                            onChange={(e) =>
                              setSelectedKeyIds((prev) =>
                                e.target.checked ? [...prev, k.id] : prev.filter((x) => x !== k.id)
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
                            {isLoading ? '解密中...' : isRevealed ? '恢复加密' : '审计解密'}
                          </button>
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

      {/* Product SKU Edit Modal */}
      {editingProduct &&
        (() => {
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
              <div className="kv-modal" style={{ maxWidth: 680 }}>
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
                  onSubmit={(e) => void handleSaveEditProduct(e)}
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
                        <span className="mono">
                          {editingProduct.lockedCount} {editUnit}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                          累计已售
                        </span>
                        <span className="mono">
                          {editingProduct.soldCount} {editUnit}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--kv-ink-muted)', display: 'block', fontSize: 11.5 }}>
                          已作废
                        </span>
                        <span className="mono">
                          {editingProduct.voidCount} {editUnit}
                        </span>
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

                  <TierPricingEditor
                    rules={editSkuForm.tierPricing}
                    unitLabel={editUnit}
                    onChange={(next) => setEditSkuForm((prev) => ({ ...prev, tierPricing: next }))}
                  />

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
                                ? `${dup.existingSkuCode ? ' · ' : '（'}${cardKeyStatusLabel(dup.existingStatus as CardKeyAdminDTO['status']).text}）`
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

      {/* Single / Batch SKU Delete Confirmation Modal */}
      {deleteSkuTargets &&
        deleteSkuTargets.length > 0 &&
        (() => {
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
