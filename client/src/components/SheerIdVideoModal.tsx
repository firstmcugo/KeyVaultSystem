import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSiteConfig } from '../context/SiteConfigContext';

export const SHEERID_GUIDE_VIDEO_SRC = '/videos/student-sheerid-guide.mp4';

interface SheerIdVideoModalProps {
  open: boolean;
  onClose: () => void;
}

export function SheerIdVideoModal({ open, onClose }: SheerIdVideoModalProps) {
  const { config } = useSiteConfig();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [loadError, setLoadError] = useState(false);
  const videoSrc = config.sheerIdVideoUrl || SHEERID_GUIDE_VIDEO_SRC;

  useEffect(() => {
    if (!open) return;

    setLoadError(false);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);

    return () => {
      if (videoRef.current) {
        videoRef.current.pause();
      }
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="kv-modal-backdrop kv-glass-backdrop kv-video-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kv-sheerid-video-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kv-modal kv-video-modal">
        <div className="kv-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="kv-led kv-led-accent" aria-hidden="true" />
            <span id="kv-sheerid-video-title" className="kv-panel-title">
              获取学生 sheerID 方式 · 视频教程
            </span>
          </div>
          <button
            type="button"
            className="kv-btn kv-btn-subtle kv-btn-sm"
            onClick={onClose}
            aria-label="关闭视频播放弹窗"
          >
            关闭
          </button>
        </div>

        <div className="kv-video-body">
          <div className="kv-video-stage">
            <video
              ref={videoRef}
              className="kv-video-player"
              src={videoSrc}
              controls
              autoPlay
              playsInline
              preload="metadata"
              onError={() => setLoadError(true)}
            >
              您的浏览器暂不支持 HTML5 视频在线播放。
            </video>
          </div>

          {loadError && (
            <div className="kv-alert kv-alert-error" role="alert">
              视频暂时加载失败，请刷新页面后重试播放。
            </div>
          )}

          <div className="kv-video-footer">
            <span className="kv-video-tip">
              在当前订单页悬空播放，支持拖拽进度条与右下角全屏观看
            </span>
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm"
              onClick={onClose}
            >
              返回订单
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

interface SheerIdGuideButtonProps {
  variant?: 'pill' | 'card' | 'table';
  compact?: boolean;
}

export function SheerIdGuideButton({
  variant = 'pill',
  compact = false,
}: SheerIdGuideButtonProps) {
  const [open, setOpen] = useState(false);

  const playIcon = (
    <svg
      className="kv-play-icon"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M4.2 2.9a.75.75 0 0 1 1.13-.65l7.9 4.75a.75.75 0 0 1 0 1.29l-7.9 4.75A.75.75 0 0 1 4.2 12.4V2.9Z" />
    </svg>
  );

  if (variant === 'card') {
    return (
      <>
        <div className={`kv-usage-box kv-sheerid-box ${compact ? 'is-compact' : ''}`}>
          <div className="kv-usage-box-info">
            <div className="kv-usage-label">
              <span className="kv-led kv-led-accent" aria-hidden="true" />
              <span>学生认证指引</span>
            </div>
            <span className="kv-sheerid-desc">
              在线观看获取学生 sheerID 认证链接视频教程（本页悬空播放）
            </span>
          </div>
          <div className="kv-usage-actions">
            <button
              type="button"
              className="kv-btn kv-btn-primary kv-btn-sm kv-video-trigger-btn"
              onClick={() => setOpen(true)}
            >
              {playIcon}
              <span>获取学生 sheerID 方式</span>
            </button>
          </div>
        </div>
        <SheerIdVideoModal open={open} onClose={() => setOpen(false)} />
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        className={`kv-btn kv-btn-sm kv-video-trigger-btn ${
          variant === 'table' ? 'kv-btn-subtle kv-video-trigger-table' : 'kv-btn-video'
        }`}
        onClick={() => setOpen(true)}
      >
        {playIcon}
        <span>获取学生 sheerID 方式</span>
      </button>
      <SheerIdVideoModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}
