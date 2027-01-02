import { useEffect, useState } from 'react';
import { formatYuan } from '../utils/format';

interface WeChatPayGuideModalProps {
  orderNo: string;
  amountCents?: number;
  onClose: () => void;
  onVerifyPaid?: () => void;
  onForceLaunch?: () => void;
}

export function WeChatPayGuideModal({
  orderNo,
  amountCents,
  onClose,
  onVerifyPaid,
  onForceLaunch,
}: WeChatPayGuideModalProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const targetUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/manage-orders?tab=pending`
      : '';

  const handleCopyLink = async () => {
    if (!targetUrl) return;
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback: select prompt for older WebViews
      window.prompt('请长按复制下方链接，在系统浏览器中打开继续付款：', targetUrl);
    }
  };

  return (
    <div
      className="kv-modal-backdrop kv-wx-guide-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="微信浏览器打开外部浏览器支付指引"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kv-wx-guide-arrow" aria-hidden="true">
        <span>点击右上角 ⋯ 选择「在默认浏览器中打开」</span>
        <span className="kv-wx-guide-arrow-icon">↗</span>
      </div>

      <div className="kv-modal">
        <div className="kv-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kv-led kv-led-warn" aria-hidden="true" />
            <span className="kv-panel-title">请在默认浏览器中打开完成支付宝付款</span>
          </div>
          <button type="button" className="kv-btn kv-btn-subtle kv-btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div
          className="kv-panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <div className="kv-alert kv-alert-warn">
            微信内置浏览器屏蔽了支付宝 App 拉起协议，无法在微信内直接唤起手机支付宝付款。您的订单已安全锁库，请按以下步骤外跳支付：
          </div>

          <div
            style={{
              borderRadius: 12,
              padding: '10px 14px',
              background: 'var(--kv-surface-subtle)',
              border: '1px solid var(--kv-border-subtle)',
            }}
          >
            <div className="kv-kv-row">
              <span className="k">待支付订单号</span>
              <span className="v mono">{orderNo}</span>
            </div>
            {typeof amountCents === 'number' && (
              <div className="kv-kv-row">
                <span className="k">应付金额</span>
                <span className="v mono">{formatYuan(amountCents)}</span>
              </div>
            )}
          </div>

          <ol className="kv-wx-steps">
            <li>
              点击微信右上角 <strong>⋯</strong> 菜单，选择{' '}
              <strong>「在默认浏览器中打开」</strong>（Safari / 手机自带浏览器）。
            </li>
            <li>
              或在下方复制链接，打开手机浏览器粘贴访问，登录后进入{' '}
              <strong>「订单管理 → 待支付订单」</strong>。
            </li>
            <li>
              点击 <strong>「拉起支付宝 App 付款」</strong> 即可自动唤起手机支付宝完成付款并自动发卡。
            </li>
          </ol>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button
              type="button"
              className="kv-btn kv-btn-primary kv-btn-lg"
              onClick={() => void handleCopyLink()}
            >
              {copied ? '已复制待支付订单链接' : '复制待支付订单链接'}
            </button>

            {onVerifyPaid && (
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-lg"
                onClick={onVerifyPaid}
              >
                我已在外部浏览器完成付款 · 刷新核验
              </button>
            )}

            {onForceLaunch && (
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                style={{ alignSelf: 'center', marginTop: 2 }}
                onClick={onForceLaunch}
              >
                仍尝试在当前页面打开支付宝收银台
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
