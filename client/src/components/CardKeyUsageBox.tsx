import { useState } from 'react';
import type { OrderDTO } from '../../../shared/types';
import { useSiteConfig } from '../context/SiteConfigContext';
import { SheerIdGuideButton } from './SheerIdVideoModal';

export const CARD_KEY_USAGE_URL = 'https://www.geminipass.si';

export function isOrderPurchaseCompleted(order: OrderDTO): boolean {
  return (
    order.status === 'delivered' ||
    order.status === 'paid' ||
    Boolean(order.deliveredKeys && order.deliveredKeys.length > 0)
  );
}

interface CardKeyUsageBoxProps {
  compact?: boolean;
}

export function CardKeyUsageBox({ compact = false }: CardKeyUsageBoxProps) {
  const { config } = useSiteConfig();
  const [copied, setCopied] = useState(false);
  const usageUrl = config.cardKeyUsageUrl || CARD_KEY_USAGE_URL;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(usageUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Link remains directly clickable and selectable
    }
  };

  return (
    <div className={`kv-usage-box ${compact ? 'is-compact' : ''}`}>
      <div className="kv-usage-box-info">
        <div className="kv-usage-label">
          <span className="kv-led kv-led-accent" aria-hidden="true" />
          <span>卡密使用地址</span>
        </div>
        <a
          href={usageUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mono kv-usage-link"
        >
          {usageUrl}
        </a>
      </div>

      <div className="kv-usage-actions">
        <button
          type="button"
          className="kv-btn kv-btn-subtle kv-btn-sm"
          onClick={() => void handleCopy()}
        >
          {copied ? '已复制' : '复制地址'}
        </button>
        <a
          href={usageUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="kv-btn kv-btn-primary kv-btn-sm"
          style={{ textDecoration: 'none' }}
        >
          前往使用
        </a>
        <SheerIdGuideButton variant="pill" />
      </div>
    </div>
  );
}
