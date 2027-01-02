import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';

interface ChangePasswordModalProps {
  onClose: () => void;
}

export function ChangePasswordModal({ onClose }: ChangePasswordModalProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (newPassword.length < 8) {
      setErrorMsg('新密码长度至少为 8 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg('两次输入的新密码不一致');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.changePassword({ currentPassword, newPassword });
      setSuccessMsg(res.message);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '修改密码失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="kv-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="修改登录密码"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kv-modal" style={{ maxWidth: 440 }}>
        <div className="kv-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kv-led kv-led-accent" aria-hidden="true" />
            <span className="kv-panel-title">修改账号密码</span>
          </div>
          <button type="button" className="kv-btn kv-btn-subtle kv-btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="kv-panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {errorMsg && (
            <div className="kv-alert kv-alert-error" role="alert">
              {errorMsg}
            </div>
          )}
          {successMsg && (
            <div className="kv-alert kv-alert-ok" role="status">
              {successMsg}
            </div>
          )}

          <div className="kv-field">
            <label className="kv-label" htmlFor="chg-cur-pwd">
              当前密码
            </label>
            <input
              id="chg-cur-pwd"
              className="kv-input"
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="请输入当前登录密码"
            />
          </div>

          <div className="kv-field">
            <label className="kv-label" htmlFor="chg-new-pwd">
              新密码（至少 8 位）
            </label>
            <input
              id="chg-new-pwd"
              className="kv-input"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="建议字母与数字组合"
            />
          </div>

          <div className="kv-field">
            <label className="kv-label" htmlFor="chg-confirm-pwd">
              确认新密码
            </label>
            <input
              id="chg-confirm-pwd"
              className="kv-input"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="请再次输入新密码"
            />
          </div>

          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="submit"
              className="kv-btn kv-btn-primary"
              style={{ flex: 1 }}
              disabled={submitting}
            >
              {submitting ? '正在保存...' : '确认修改密码'}
            </button>
            <button type="button" className="kv-btn kv-btn-subtle" onClick={onClose}>
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
