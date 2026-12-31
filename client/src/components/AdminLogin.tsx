import { useState } from 'react';
import type { AuthUser } from '../../../shared/types';
import { api, ApiError } from '../api/client';

interface AdminLoginProps {
  onSuccess: (user: AuthUser) => void;
}

export function AdminLogin({ onSuccess }: AdminLoginProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const res = await api.adminLogin({ username, password });
      onSuccess(res.user);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '管理员验证失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ maxWidth: 440, margin: '48px auto' }}>
      <section className="kv-panel">
        <div className="kv-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kv-led kv-led-accent" aria-hidden="true" />
            <span className="kv-panel-title">后台管理系统身份核验</span>
          </div>
          <span className="mono" style={{ fontSize: 11, color: 'var(--kv-ink-muted)' }}>
            ADMIN GATE
          </span>
        </div>

        <form
          onSubmit={handleSubmit}
          className="kv-panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
        >
          <p style={{ fontSize: 13, color: 'var(--kv-ink-secondary)' }}>
            请输入预设的管理员账号与密码。系统启用 bcrypt 强校验、HttpOnly 会话令牌与连续 5 次输错自动锁定 15 分钟防护。
          </p>

          {errorMsg && (
            <div className="kv-alert kv-alert-error" role="alert">
              {errorMsg}
            </div>
          )}

          <div className="kv-field">
            <label className="kv-label" htmlFor="admin-user">
              账号
            </label>
            <input
              id="admin-user"
              className="kv-input mono"
              required
              autoComplete="username"
              placeholder="请输入账号"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="kv-field">
            <label className="kv-label" htmlFor="admin-pass">
              管理员密码
            </label>
            <input
              id="admin-pass"
              className="kv-input mono"
              type="password"
              required
              autoComplete="current-password"
              placeholder="请输入管理员密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <button
            type="submit"
            className="kv-btn kv-btn-primary kv-btn-lg"
            disabled={submitting}
          >
            {submitting ? '正在校验权限...' : '登录后台'}
          </button>
        </form>
      </section>
    </div>
  );
}
