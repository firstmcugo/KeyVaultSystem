import type { ProductDTO } from '../../../shared/types';
import { formatYuan, productTypeUnit } from '../utils/format';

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
  const isAccount = product.productType === 'account';
  const unitLabel = productTypeUnit(product.productType);
  const tierRules = product.tierPricing ?? [];

  const statusTone = isSoldOut ? 'is-off' : isLowStock ? 'is-warn' : 'is-ok';
  const ledClass = isSoldOut ? 'kv-led-off' : isLowStock ? 'kv-led-warn' : 'kv-led-ok';
  const statusText = isSoldOut
    ? '余额不足 · 暂停下单'
    : isLowStock
      ? '低库存预警'
      : isAccount
        ? '成品号现货 · 自动发号'
        : '现货可立即发卡';

  return (
    <button
      type="button"
      className={`kv-spec-row ${selected ? 'is-selected' : ''} ${isSoldOut ? 'is-soldout' : ''}`}
      onClick={() => onSelect(product)}
      aria-pressed={selected}
    >
      <div className="kv-spec-info">
        <div className="kv-spec-sku" style={{ flexWrap: 'wrap' }}>
          <span>{product.skuCode}</span>
          <span>/</span>
          <span>{product.category}</span>
          {isAccount && <span className="kv-account-pill">成品号</span>}
          {selected && (
            <span style={{ color: 'var(--kv-accent)', fontWeight: 500 }}>· 已选中</span>
          )}
        </div>
        <div className="kv-spec-name">{product.name}</div>
        <div className="kv-spec-desc">{product.description}</div>
        {tierRules.length > 0 && (
          <div className="kv-tier-pill-row" aria-label="多件阶梯优惠">
            {tierRules.slice(0, 3).map((r) => (
              <span key={r.minQty} className="kv-tier-pill mono">
                满 {r.minQty} {unitLabel} {(r.discountPercent / 10).toFixed(r.discountPercent % 10 === 0 ? 0 : 1)} 折
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="kv-spec-price-col">
        <div className="kv-spec-price">{formatYuan(product.priceCents)}</div>
        <div className="kv-spec-cap mono">单笔上限 {product.maxPerOrder} {unitLabel}</div>
      </div>

      <div className="kv-spec-stock-col">
        <div
          key={`${product.id}-${product.stockCount}-${flashTick}`}
          className="kv-stock-num kv-stock-flash"
          style={{ color: isSoldOut ? 'var(--kv-led-off)' : 'var(--kv-ink)' }}
        >
          {product.stockCount} {unitLabel}
        </div>
        <span className={`kv-status-tag ${statusTone}`}>
          <span className={`kv-led ${ledClass}`} aria-hidden="true" />
          <span>{statusText}</span>
        </span>
      </div>
    </button>
  );
}
