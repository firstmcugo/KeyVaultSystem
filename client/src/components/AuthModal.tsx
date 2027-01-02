import { useEffect, useRef, useState } from 'react';
import type { AuthUser, EmailVerificationPurpose } from '../../../shared/types';
import { api, ApiError } from '../api/client';

interface AuthModalProps {
  onClose: () => void;
  onSuccess: (user: AuthUser) => void;
}

type AuthMode = 'login' | 'register' | 'reset';
type LoginMethod = 'password' | 'email_code';

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function AuthModal({ onClose, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [loginMethod, setLoginMethod] = useState<LoginMethod>('password');

  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [password, setPassword] = useState('');

  const [sendingCode, setSendingCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [cooldowns, setCooldowns] = useState<Record<EmailVerificationPurpose, number>>({
    login: 0,
    register: 0,
    reset_password: 0,
  });

  const codeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const hasActiveCooldown =
    cooldowns.login > 0 || cooldowns.register > 0 || cooldowns.reset_password > 0;

  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = window.setInterval(() => {
      setCooldowns((prev) => ({
        login: prev.login > 0 ? prev.login - 1 : 0,
        register: prev.register > 0 ? prev.register - 1 : 0,
        reset_password: prev.reset_password > 0 ? prev.reset_password - 1 : 0,
      }));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCooldown]);

  const activePurpose: EmailVerificationPurpose =
    mode === 'register' ? 'register' : mode === 'reset' ? 'reset_password' : 'login';
  const activeCooldown = cooldowns[activePurpose];
  const needsEmailCode =
    mode === 'register' || mode === 'reset' || loginMethod === 'email_code';

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setEmailCode('');
    setPassword('');
    setErrorMsg(null);
    setNoticeMsg(null);
  };

  const switchLoginMethod = (nextMethod: LoginMethod) => {
    setLoginMethod(nextMethod);
    setEmailCode('');
    setErrorMsg(null);
    setNoticeMsg(null);
  };

  const handleSendCode = async () => {
    setErrorMsg(null);
    setNoticeMsg(null);

    const normalizedEmail = email.trim();
    if (!BASIC_EMAIL_RE.test(normalizedEmail)) {
      setErrorMsg('请先输入有效的邮箱地址');
      return;
    }

    setSendingCode(true);
    try {
      const res = await api.sendAuthEmailCode({
        email: normalizedEmail,
        purpose: activePurpose,
      });
      setEmail(res.email);
      setCooldowns((prev) => ({ ...prev, [activePurpose]: res.cooldownSeconds }));
      setNoticeMsg(`${res.message}，请注意查收（如未收到请检查垃圾邮件箱）。`);
      window.setTimeout(() => codeInputRef.current?.focus(), 0);
    } catch (err) {
      if (err instanceof ApiError) {
        const retryAfter = Number(err.meta?.retryAfterSeconds ?? 0);
        if (retryAfter > 0) {
          setCooldowns((prev) => ({
            ...prev,
            [activePurpose]: Math.max(prev[activePurpose], Math.ceil(retryAfter)),
          }));
        }
        setErrorMsg(err.message);
      } else {
        setErrorMsg('验证码发送失败，请稍后重试');
      }
    } finally {
      setSendingCode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (needsEmailCode && !/^\d{6}$/.test(emailCode.trim())) {
      setErrorMsg('请输入 6 位数字邮箱验证码');
      return;
    }

    setSubmitting(true);
    try {
      const res =
        mode === 'register'
          ? await api.register({
              username,
              email,
              emailCode: emailCode.trim(),
              password,
            })
          : mode === 'reset'
            ? await api.resetPassword({
                email,
                emailCode: emailCode.trim(),
                newPassword: password,
              })
            : loginMethod === 'email_code'
              ? await api.loginWithEmailCode({
                  email,
                  emailCode: emailCode.trim(),
                })
              : await api.login({ username, password });
      onSuccess(res.user);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '操作失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle =
    mode === 'login' ? '账号登录' : mode === 'register' ? '注册买家账号' : '邮箱找回 / 重置密码';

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
          <span className="kv-panel-title">{modalTitle}</span>
          <button type="button" className="kv-btn kv-btn-subtle kv-btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="kv-panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {mode === 'login' && (
            <div className="kv-auth-tabs" role="tablist" aria-label="登录方式">
              <button
                type="button"
                role="tab"
                aria-selected={loginMethod === 'password'}
                className={`kv-auth-tab ${loginMethod === 'password' ? 'is-active' : ''}`}
                onClick={() => switchLoginMethod('password')}
              >
                密码登录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={loginMethod === 'email_code'}
                className={`kv-auth-tab ${loginMethod === 'email_code' ? 'is-active' : ''}`}
                onClick={() => switchLoginMethod('email_code')}
              >
                邮箱验证码登录
              </button>
            </div>
          )}

          {mode === 'register' && (
            <div className="kv-auth-hint">
              为防止批量创建垃圾账号，新注册账号需先完成真实邮箱 6 位验证码校验（不支持临时邮箱）。
            </div>
          )}

          {mode === 'reset' && (
            <div className="kv-auth-hint">
              输入注册时绑定的买家邮箱，获取 6 位验证码后即可设置新密码并自动登录。
            </div>
          )}

          {mode === 'login' && loginMethod === 'email_code' && (
            <div className="kv-auth-hint">
              使用已注册买家邮箱获取 6 位验证码即可安全登录；管理员账号请使用「密码登录」。
            </div>
          )}

          {errorMsg && (
            <div className="kv-alert kv-alert-error" role="alert">
              {errorMsg}
            </div>
          )}
          {noticeMsg && (
            <div className="kv-alert kv-alert-ok" role="status">
              {noticeMsg}
            </div>
          )}

          {(mode === 'register' || (mode === 'login' && loginMethod === 'password')) && (
            <div className="kv-field">
              <label className="kv-label" htmlFor="auth-username">
                {mode === 'login' ? '账号或邮箱' : '用户名（3–32 位字母数字下划线）'}
              </label>
              <input
                id="auth-username"
                className="kv-input"
                required
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={mode === 'login' ? '请输入用户名或已绑定邮箱' : '请设置用户名'}
              />
            </div>
          )}

          {needsEmailCode && (
            <>
              <div className="kv-field">
                <label className="kv-label" htmlFor="auth-email">
                  {mode === 'reset' ? '已注册的绑定邮箱' : '邮箱地址'}
                </label>
                <input
                  id="auth-email"
                  className="kv-input"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                />
              </div>

              <div className="kv-field">
                <label className="kv-label" htmlFor="auth-email-code">
                  邮箱验证码（6 位数字）
                </label>
                <div className="kv-code-row">
                  <input
                    ref={codeInputRef}
                    id="auth-email-code"
                    className="kv-input kv-code-input"
                    type="text"
                    inputMode="numeric"
                    pattern="\d{6}"
                    maxLength={6}
                    required
                    autoComplete="one-time-code"
                    value={emailCode}
                    onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="输入 6 位验证码"
                  />
                  <button
                    type="button"
                    className="kv-btn kv-btn-subtle kv-code-send-btn"
                    disabled={sendingCode || activeCooldown > 0}
                    onClick={() => void handleSendCode()}
                  >
                    {sendingCode
                      ? '发送中...'
                      : activeCooldown > 0
                        ? `${activeCooldown}s 后重发`
                        : '获取验证码'}
                  </button>
                </div>
              </div>
            </>
          )}

          {(mode === 'register' ||
            mode === 'reset' ||
            (mode === 'login' && loginMethod === 'password')) && (
            <div className="kv-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="kv-label" htmlFor="auth-password">
                  {mode === 'login'
                    ? '密码'
                    : mode === 'reset'
                      ? '设置新密码（至少 8 位）'
                      : '密码（至少 8 位）'}
                </label>
                {mode === 'login' && loginMethod === 'password' && (
                  <button
                    type="button"
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--kv-accent)',
                      cursor: 'pointer',
                      padding: 0,
                      fontSize: 12,
                      fontWeight: 500,
                    }}
                    onClick={() => switchMode('reset')}
                  >
                    忘记密码？
                  </button>
                )}
              </div>
              <input
                id="auth-password"
                className="kv-input"
                type="password"
                required
                minLength={mode === 'login' ? 1 : 8}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'reset' ? '请输入新登录密码（至少 8 位）' : '请输入密码'}
              />
            </div>
          )}

          <button
            type="submit"
            className="kv-btn kv-btn-primary kv-btn-lg"
            disabled={submitting}
          >
            {submitting
              ? '正在验证身份...'
              : mode === 'register'
                ? '验证邮箱并创建账号'
                : mode === 'reset'
                  ? '重置密码并登录'
                  : loginMethod === 'email_code'
                    ? '验证码登录'
                    : '登录'}
          </button>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 12,
              color: 'var(--kv-ink-secondary)',
            }}
          >
            <span>
              {mode === 'login'
                ? '还没有买家账号？'
                : mode === 'reset'
                  ? '想起密码了？'
                  : '已有账号？'}
            </span>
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
              onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
            >
              {mode === 'login' ? '立即注册' : '返回登录'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
