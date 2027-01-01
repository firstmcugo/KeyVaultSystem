import { useState } from 'react';
import type { AuthUser } from '../../../shared/types';
import { api, ApiError } from '../api/client';

interface AuthModalProps {
  onClose: () => void;
  onSuccess: (user: AuthUser) => void;
}

export function AuthModal({ onClose, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const res =
        mode === 'login'
          ? await api.login({ username, password })
          : await api.register({ username, email, password });
      onSuccess(res.user);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '操作失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="kv-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="账号认证"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kv-modal">
        <div className="kv-panel-head">
          <span className="kv-panel-title">{mode === 'login' ? '账号登录' : '注册买家账号'}</span>
          <button type="button" className="kv-btn kv-btn-subtle kv-btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="kv-panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {errorMsg && <div className="kv-alert kv-alert-error">{errorMsg}</div>}

          <div className="kv-field">
            <label className="kv-label" htmlFor="auth-username">
              {mode === 'login' ? '账号' : '用户名（3–32 位字母数字下划线）'}
            </label>
            <input
              id="auth-username"
              className="kv-input"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={mode === 'login' ? '请输入账号' : '请设置用户名'}
            />
          </div>

          {mode === 'register' && (
            <div className="kv-field">
              <label className="kv-label" htmlFor="auth-email">
                邮箱地址
              </label>
              <input
                id="auth-email"
                className="kv-input"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
              />
            </div>
          )}

          <div className="kv-field">
            <label className="kv-label" htmlFor="auth-password">
              密码（至少 8 位）
            </label>
            <input
              id="auth-password"
              className="kv-input"
              type="password"
              required
              minLength={8}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入密码"
            />
          </div>

          <button
            type="submit"
            className="kv-btn kv-btn-primary kv-btn-lg"
            disabled={submitting}
          >
            {submitting ? '正在验证身份...' : mode === 'login' ? '登录' : '创建账号并登录'}
          </button>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 12,
              color: 'var(--kv-ink-secondary)',
            }}
          >
            <span>{mode === 'login' ? '还没有买家账号？' : '已有账号？'}</span>
            <button
              type="button"
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--kv-accent)',
                cursor: 'pointer',
                padding: 0,
                fontWeight: 500,
              }}
              onClick={() => {
                setMode(mode === 'login' ? 'register' : 'login');
                setErrorMsg(null);
              }}
            >
              {mode === 'login' ? '立即注册' : '返回登录'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
