import { useState } from 'react';
import { useSiteConfig } from '../context/SiteConfigContext';

interface StockTickerBarProps {
  totalAvailableKeys: number;
  inStockSkuCount: number;
  activeSkuCount: number;
  flashTick: number;
}

export function StockTickerBar({
  totalAvailableKeys,
  inStockSkuCount,
  activeSkuCount,
  flashTick,
}: StockTickerBarProps) {
  const { config } = useSiteConfig();
  const [supportOpen, setSupportOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const supportUrl = config.supportUrl;
  const supportLabel = config.supportLabel;

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(supportUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback: link remains directly selectable and clickable
    }
  };

  return (
    <>
      <section className="kv-dispatch-strip" aria-label="实时库存总览与在线客服">
        <div className="kv-dispatch-cell">
          <div className="kv-metric-label">
            <span
              className={`kv-led ${totalAvailableKeys > 0 ? 'kv-led-ok' : 'kv-led-off'}`}
              aria-hidden="true"
            />
            <span>全站可用卡密余额</span>
          </div>
          <div key={flashTick} className="kv-metric-value kv-stock-flash">
            {totalAvailableKeys}
            <span className="kv-metric-unit">张</span>
          </div>
        </div>

        <div className="kv-dispatch-cell">
          <div className="kv-metric-label">
            <span className="kv-led kv-led-accent" aria-hidden="true" />
            <span>当前可购规格</span>
          </div>
          <div className="kv-metric-value">
            {inStockSkuCount}
            <span className="kv-metric-unit">/ {activeSkuCount} 项</span>
          </div>
        </div>

        <button
          type="button"
          className="kv-dispatch-cell kv-dispatch-action"
          onClick={() => setSupportOpen(true)}
          aria-haspopup="dialog"
        >
          <div className="kv-metric-label">
            <span className="kv-led kv-led-ok" aria-hidden="true" />
            <span>在线售后</span>
          </div>
          <div className="kv-support-cell-row">
            <span className="kv-support-title">{supportLabel}</span>
            <span className="kv-support-cta">点击查看链接 →</span>
          </div>
        </button>
      </section>

      {supportOpen && (
        <div
          className="kv-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={supportLabel}
          onClick={(e) => {
            if (e.target === e.currentTarget) setSupportOpen(false);
          }}
        >
          <div className="kv-modal" style={{ maxWidth: 460 }}>
            <div className="kv-panel-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="kv-led kv-led-accent" aria-hidden="true" />
                <span className="kv-panel-title">{supportLabel}</span>
              </div>
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                onClick={() => setSupportOpen(false)}
              >
                关闭
              </button>
            </div>

            <div
              className="kv-panel-body"
              style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
            >
              <p style={{ fontSize: 13.5, color: 'var(--kv-ink-secondary)', lineHeight: 1.6 }}>
                如遇下单、补货或售后问题，请通过以下官方售后通道联系处理：
              </p>

              <div className="kv-support-link-box">
                <a
                  href={supportUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mono kv-support-link"
                >
                  {supportUrl}
                </a>
              </div>

              <div className="kv-support-actions">
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle"
                  style={{ flex: 1 }}
                  onClick={() => void handleCopyLink()}
                >
                  {copied ? '已复制链接' : '复制售后链接'}
                </button>
                <a
                  href={supportUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="kv-btn kv-btn-primary"
                  style={{ flex: 1, textDecoration: 'none' }}
                >
                  前往联系售后
                </a>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
