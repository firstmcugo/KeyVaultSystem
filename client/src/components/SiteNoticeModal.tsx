import { useEffect } from 'react';
import { useSiteConfig } from '../context/SiteConfigContext';

interface SiteNoticeModalProps {
  open: boolean;
  onClose: () => void;
}

export function SiteNoticeModal({ open, onClose }: SiteNoticeModalProps) {
  const { config } = useSiteConfig();
  const visible = open && config.siteNoticeEnabled && config.siteNoticeItems.length > 0;

  useEffect(() => {
    if (!visible) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [visible, onClose]);

  if (!visible) return null;

  return (
    <div
      className="kv-modal-backdrop kv-glass-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kv-site-notice-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kv-modal kv-notice-modal">
        <div className="kv-panel-head kv-notice-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kv-led kv-led-accent" aria-hidden="true" />
            <span id="kv-site-notice-title" className="kv-panel-title">
              {config.siteNoticeTitle}
            </span>
          </div>
          <button
            type="button"
            className="kv-btn kv-btn-subtle kv-btn-sm"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            关闭
          </button>
        </div>

        <div className="kv-panel-body kv-notice-body">
          <ol className="kv-notice-list">
            {config.siteNoticeItems.map((text, idx) => (
              <li key={idx} className="kv-notice-item">
                <span className="kv-notice-index mono" aria-hidden="true">
                  {idx + 1}
                </span>
                <p className="kv-notice-text">{text}</p>
              </li>
            ))}
          </ol>

          <button
            type="button"
            className="kv-btn kv-btn-primary kv-btn-lg kv-notice-confirm"
            onClick={onClose}
          >
            我已知晓，进入商店
          </button>
        </div>
      </div>
    </div>
  );
}
