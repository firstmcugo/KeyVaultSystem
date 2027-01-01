import type { ProductDTO } from '../../../shared/types';
import { formatYuan } from '../utils/format';

interface ProductSpecRowProps {
  product: ProductDTO;
  selected: boolean;
  flashTick: number;
  onSelect: (product: ProductDTO) => void;
}

export function ProductSpecRow({
  product,
  selected,
  flashTick,
  onSelect,
}: ProductSpecRowProps) {
  const isSoldOut = product.stockCount <= 0;
  const isLowStock = product.stockCount > 0 && product.stockCount <= 5;

  const statusTone = isSoldOut ? 'is-off' : isLowStock ? 'is-warn' : 'is-ok';
  const ledClass = isSoldOut ? 'kv-led-off' : isLowStock ? 'kv-led-warn' : 'kv-led-ok';
  const statusText = isSoldOut ? '余额不足 · 暂停下单' : isLowStock ? '低库存预警' : '现货可立即发卡';

  return (
    <button
      type="button"
      className={`kv-spec-row ${selected ? 'is-selected' : ''} ${isSoldOut ? 'is-soldout' : ''}`}
      onClick={() => onSelect(product)}
      aria-pressed={selected}
    >
      <div className="kv-spec-info">
        <div className="kv-spec-sku">
          <span>{product.skuCode}</span>
          <span>/</span>
          <span>{product.category}</span>
          {selected && (
            <span style={{ color: 'var(--kv-accent)', fontWeight: 500 }}>· 已选中</span>
          )}
        </div>
        <div className="kv-spec-name">{product.name}</div>
        <div className="kv-spec-desc">{product.description}</div>
      </div>

      <div className="kv-spec-price-col">
        <div className="kv-spec-price">{formatYuan(product.priceCents)}</div>
        <div className="kv-spec-cap mono">单笔上限 {product.maxPerOrder} 张</div>
      </div>

      <div className="kv-spec-stock-col">
        <div
          key={`${product.id}-${product.stockCount}-${flashTick}`}
          className="kv-stock-num kv-stock-flash"
          style={{ color: isSoldOut ? 'var(--kv-led-off)' : 'var(--kv-ink)' }}
        >
          {product.stockCount} 张
        </div>
        <span className={`kv-status-tag ${statusTone}`}>
          <span className={`kv-led ${ledClass}`} aria-hidden="true" />
          <span>{statusText}</span>
        </span>
      </div>
    </button>
  );
}
