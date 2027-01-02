import type { AuthUser } from '../../../shared/types';
import { BrandLogo } from './BrandLogo';

export type ActiveRoute = 'store' | 'orders' | 'manage' | 'admin';

interface TopBarProps {
  activeRoute: ActiveRoute;
  onNavigate: (route: ActiveRoute) => void;
  user: AuthUser | null;
  onOpenAuth: () => void;
  onOpenChangePassword?: () => void;
  onLogout: () => void;
}

export function TopBar({
  activeRoute,
  onNavigate,
  user,
  onOpenAuth,
  onOpenChangePassword,
  onLogout,
}: TopBarProps) {
  const isAdmin = user?.role === 'admin';
  const isAdminConsole = activeRoute === 'admin';
  // Never expose literal "admin" in the top-bar account display box
  const displayAccountLabel = user
    ? isAdmin || user.username.toLowerCase() === 'admin'
      ? '账号'
      : user.username
    : '';

  return (
    <header className="kv-topbar">
      <div className="kv-container kv-topbar-inner">
        <button
          type="button"
          className="kv-brand"
          onClick={() => onNavigate('store')}
          aria-label="淘淘快递员首页"
        >
          <BrandLogo size={30} />
          <span className="kv-brand-name">
            <span className="kv-brand-tb">淘淘</span>快递员
          </span>
          <span className="kv-brand-sub">
            {isAdminConsole ? '后台运营控制台' : '数字卡密自动发卡商店'}
          </span>
        </button>

        {!isAdminConsole && (
          <nav className="kv-nav" aria-label="主导航">
            <button
              type="button"
              className={`kv-nav-btn ${activeRoute === 'store' ? 'is-active' : ''}`}
              onClick={() => onNavigate('store')}
            >
              发卡柜台
            </button>
            <button
              type="button"
              className={`kv-nav-btn ${activeRoute === 'orders' ? 'is-active' : ''}`}
              onClick={() => onNavigate('orders')}
            >
              查单提取
            </button>
            <button
              type="button"
              className={`kv-nav-btn ${activeRoute === 'manage' ? 'is-active' : ''}`}
              onClick={() => onNavigate('manage')}
            >
              订单管理
            </button>
          </nav>
        )}

        <div className="kv-topbar-right">
          {user ? (
            <div className="kv-topbar-account">
              {isAdmin && (
                <button
                  type="button"
                  className={`kv-btn kv-btn-sm ${activeRoute === 'admin' ? 'kv-btn-primary' : 'kv-btn-subtle'}`}
                  onClick={() => onNavigate(activeRoute === 'admin' ? 'store' : 'admin')}
                >
                  {activeRoute === 'admin' ? '返回前台' : '控制台'}
                </button>
              )}
              <span className="mono kv-topbar-username" title={displayAccountLabel}>
                {displayAccountLabel}
              </span>
              {onOpenChangePassword && (
                <button
                  type="button"
                  className="kv-btn kv-btn-subtle kv-btn-sm"
                  onClick={onOpenChangePassword}
                  title="修改登录密码"
                >
                  改密
                </button>
              )}
              <button
                type="button"
                className="kv-btn kv-btn-subtle kv-btn-sm"
                onClick={onLogout}
              >
                退出
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm"
              onClick={onOpenAuth}
            >
              账号登录
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
