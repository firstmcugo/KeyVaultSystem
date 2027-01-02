import { useEffect } from 'react';

interface SiteNoticeModalProps {
  open: boolean;
  onClose: () => void;
}

const NOTICE_ITEMS = [
  '本站售卖卡密或成品号，一旦售出概不退款，卡密认证失败可重复使用。',
  '购买成功后订单显示卡密和认证网址，进入认证网址查看认证步骤。',
  '有售后需求点击主页售后按钮。',
] as const;

export function SiteNoticeModal({ open, onClose }: SiteNoticeModalProps) {
  useEffect(() => {
    if (!open) return;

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
  }, [open, onClose]);

  if (!open) return null;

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
              购前须知与售后说明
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
            {NOTICE_ITEMS.map((text, idx) => (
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
