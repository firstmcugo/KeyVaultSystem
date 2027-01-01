interface PaginationBarProps {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  pageSizeOptions?: number[];
  itemLabel?: string;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextPageSize: number) => void;
}

function buildPageNumbers(current: number, total: number): Array<number | 'ellipsis'> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: Array<number | 'ellipsis'> = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);

  if (left > 2) pages.push('ellipsis');
  for (let p = left; p <= right; p++) {
    pages.push(p);
  }
  if (right < total - 1) pages.push('ellipsis');
  pages.push(total);
  return pages;
}

export function PaginationBar({
  total,
  page,
  pageSize,
  totalPages,
  pageSizeOptions = [10, 20, 50],
  itemLabel = '条记录',
  onPageChange,
  onPageSizeChange,
}: PaginationBarProps) {
  const safeTotalPages = Math.max(1, totalPages);
  const safePage = Math.min(Math.max(1, page), safeTotalPages);
  const pages = buildPageNumbers(safePage, safeTotalPages);

  return (
    <div className="kv-pagination" aria-label="分页导航">
      <div className="kv-pagination-meta">
        <span>
          共 <strong className="mono">{total}</strong> {itemLabel} · 第{' '}
          <strong className="mono">{safePage}</strong> / <span className="mono">{safeTotalPages}</span> 页
        </span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>每页</span>
          <select
            className="kv-select mono"
            style={{ width: 76, height: 28, padding: '0 8px', fontSize: 12 }}
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
          >
            {pageSizeOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt} 条
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="kv-pagination-controls">
        <button
          type="button"
          className="kv-page-btn kv-page-edge"
          disabled={safePage <= 1}
          onClick={() => onPageChange(1)}
        >
          首页
        </button>
        <button
          type="button"
          className="kv-page-btn"
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
        >
          上一页
        </button>

        {pages.map((item, idx) =>
          item === 'ellipsis' ? (
            <span key={`e-${idx}`} className="mono" style={{ padding: '0 4px', color: 'var(--kv-ink-muted)' }}>
              ...
            </span>
          ) : (
            <button
              key={item}
              type="button"
              className={`kv-page-btn ${item === safePage ? 'is-active' : ''}`}
              aria-current={item === safePage ? 'page' : undefined}
              onClick={() => onPageChange(item)}
            >
              {item}
            </button>
          )
        )}

        <button
          type="button"
          className="kv-page-btn"
          disabled={safePage >= safeTotalPages}
          onClick={() => onPageChange(safePage + 1)}
        >
          下一页
        </button>
        <button
          type="button"
          className="kv-page-btn kv-page-edge"
          disabled={safePage >= safeTotalPages}
          onClick={() => onPageChange(safeTotalPages)}
        >
          末页
        </button>
      </div>
    </div>
  );
}
