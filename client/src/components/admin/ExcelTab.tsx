import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExcelImportReport, ProductDTO } from '../../../../shared/types';
import { api, ApiError } from '../../api/client';
import { formatTime } from '../../utils/format';

type ExcelSubTab = 'upload' | 'batches';

interface ExcelTabProps {
  refreshSignal: number;
  onNotice: (type: 'ok' | 'error', text: string) => void;
  onClearNotice: () => void;
  onCatalogMutated: () => void;
}

export function ExcelTab({
  refreshSignal,
  onNotice,
  onClearNotice,
  onCatalogMutated,
}: ExcelTabProps) {
  const [excelSubTab, setExcelSubTab] = useState<ExcelSubTab>('upload');
  const [allProducts, setAllProducts] = useState<
    Array<ProductDTO & { lockedCount: number; voidCount: number }>
  >([]);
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

  const loadExcelHistory = useCallback(async () => {
    try {
      const [pRes, bRes] = await Promise.all([api.getAdminProducts(), api.getImportBatches()]);
      setAllProducts(pRes.products);
      setBatches(bRes.batches);
      setExcelTargetProductId((prev) =>
        prev || (pRes.products.length > 0 ? String(pRes.products[0].id) : '')
      );
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '加载 Excel 导入记录失败');
    }
  }, [onNotice]);

  useEffect(() => {
    void loadExcelHistory();
  }, [loadExcelHistory, refreshSignal]);

  const handleExcelSubmit = async (dryRun: boolean) => {
    if (!excelFile) {
      onNotice('error', '请先选择或拖拽一个 .xlsx / .csv 文件');
      return;
    }
    if (excelMode === 'single_sku' && !excelTargetProductId) {
      onNotice('error', '请先选择要补货的目标商品 SKU');
      return;
    }

    setExcelBusy(true);
    onClearNotice();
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
        onNotice(
          'ok',
          `干跑预校验完成：共扫描 ${res.report.totalRows} 行，其中 ${res.report.validRows} 行可入库（重复 ${res.report.duplicateInFile + res.report.duplicateInDb} 行，异常 ${res.report.invalidRows} 行）。核对无误后点击「确认正式入库」。`
        );
      } else {
        onNotice(
          'ok',
          `批次 ${res.report.batchNo} 事务入库成功：已加密写入 ${res.report.insertedRows} 张卡密，前台余额已通过 SSE 实时更新！`
        );
        await loadExcelHistory();
        onCatalogMutated();
      }
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : 'Excel 导入处理失败');
    } finally {
      setExcelBusy(false);
    }
  };

  return (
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

          <div
            className="kv-panel-body kv-scroll-body"
            style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
          >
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
                        {b.totalRows} /{' '}
                        <span style={{ color: 'var(--kv-led-ok)' }}>{b.insertedRows}</span> /{' '}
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
  );
}
