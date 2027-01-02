import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type { AuthUser, ProductDTO, StockUpdateEvent } from '../../shared/types';
import { api, ApiError } from './api/client';
import { useSiteConfig } from './context/SiteConfigContext';
import { TopBar, type ActiveRoute } from './components/TopBar';
import { StockTickerBar } from './components/StockTickerBar';
import { ProductSpecRow } from './components/ProductSpecRow';
import { CheckoutPanel, type CheckoutStep } from './components/CheckoutPanel';
import { OrderLookupView } from './components/OrderLookupView';
import { OrderManageView, type OrderManageSubTab } from './components/OrderManageView';
import { AuthModal } from './components/AuthModal';
import { ChangePasswordModal } from './components/ChangePasswordModal';
import { AlipayReturnPage } from './components/AlipayReturnPage';
import { TweaksPanel } from './components/TweaksPanel';
import { SiteNoticeModal } from './components/SiteNoticeModal';
import { formatYuan, productTypeUnit } from './utils/format';

const LazyAdminDashboard = lazy(() =>
  import('./components/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
import {
  ALIPAY_LAUNCH_CANCELLED_EVENT,
  BEFORE_ALIPAY_NAVIGATE_EVENT,
  cleanupAlipayOverlay,
  consumePendingAlipayReturn,
  didReturnFromHiddenAlipayLaunch,
  noteDocumentHiddenForAlipayReturn,
  peekPendingAlipayReturn,
} from './utils/alipayLauncher';

type PageView = ActiveRoute | 'alipay_return';

function readRouteFromPath(): PageView {
  const path = window.location.pathname.toLowerCase();
  if (path.startsWith('/payment/alipay/return')) return 'alipay_return';
  if (path.startsWith('/manage-orders')) return 'manage';
  if (path.startsWith('/admin')) return 'admin';
  if (path.startsWith('/orders')) return 'orders';
  return 'store';
}

function readOrderManageSubTabFromSearch(): OrderManageSubTab {
  const tab = new URLSearchParams(window.location.search).get('tab');
  return tab === 'pending' ? 'pending' : 'completed';
}

/**
 * Case-insensitive fuzzy matcher supporting:
 * 1. Multi-keyword substring match (space-separated tokens all match across SKU/name/category/desc/price)
 * 2. Ordered character subsequence match for partial/abbreviated queries (e.g. "cld30" -> "CLOUD-PRO-30D")
 */
function matchesFuzzyQuery(product: ProductDTO, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;

  const haystack = [
    product.skuCode,
    product.name,
    product.category,
    product.description,
    product.productType === 'account' ? '成品号 账号密码' : '卡密',
    `${(product.priceCents / 100).toFixed(2)}`,
    `${Math.floor(product.priceCents / 100)}元`,
  ]
    .join(' ')
    .toLowerCase();

  const tokens = q.split(/\s+/).filter(Boolean);
  const allTokensMatch = tokens.every((tok) => {
    if (haystack.includes(tok)) return true;
    // Subsequence fuzzy fallback for short partial abbreviations
    let hi = 0;
    for (let ti = 0; ti < tok.length; ti++) {
      const idx = haystack.indexOf(tok[ti], hi);
      if (idx === -1) return false;
      hi = idx + 1;
    }
    return true;
  });

  return allTokensMatch;
}

function readInitialNavigationState(): { route: PageView; subTab: OrderManageSubTab } {
  const pathRoute = readRouteFromPath();
  if (pathRoute !== 'alipay_return' && peekPendingAlipayReturn()) {
    return { route: 'manage', subTab: 'pending' };
  }
  return { route: pathRoute, subTab: readOrderManageSubTabFromSearch() };
}

export function App() {
  const { config: siteConfig, setConfigDirectly } = useSiteConfig();
  const initialNav = useMemo(() => readInitialNavigationState(), []);
  const [route, setRoute] = useState<PageView>(initialNav.route);
  const [orderManageSubTab, setOrderManageSubTab] = useState<OrderManageSubTab>(initialNav.subTab);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [changePwdModalOpen, setChangePwdModalOpen] = useState(false);
  const [siteNoticeOpen, setSiteNoticeOpen] = useState<boolean>(
    () => initialNav.route !== 'alipay_return' && initialNav.route !== 'admin'
  );

  const [products, setProducts] = useState<ProductDTO[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<number | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>('全部');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [mobileCheckoutOpen, setMobileCheckoutOpen] = useState(false);
  const [checkoutStep, setCheckoutStep] = useState<CheckoutStep>('form');

  const [flashTick, setFlashTick] = useState(0);

  const navigate = useCallback(
    (next: ActiveRoute, overrideUser?: AuthUser | null, manageTab?: OrderManageSubTab) => {
      const effectiveUser = overrideUser !== undefined ? overrideUser : user;
      const target: ActiveRoute =
        next === 'admin' && effectiveUser?.role !== 'admin' ? 'store' : next;
      setRoute(target);

      let nextUrl = '/';
      if (target === 'manage') {
        const chosenTab = manageTab ?? orderManageSubTab;
        setOrderManageSubTab(chosenTab);
        nextUrl = `/manage-orders?tab=${chosenTab}`;
      } else if (target !== 'store') {
        nextUrl = `/${target}`;
      }

      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.pushState({}, '', nextUrl);
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    },
    [user, orderManageSubTab]
  );

  const goOrderManage = useCallback((subTab: OrderManageSubTab) => {
    setOrderManageSubTab(subTab);
    setRoute('manage');
    const nextUrl = `/manage-orders?tab=${subTab}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.pushState({}, '', nextUrl);
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  // Deterministically route to Order Management (Pending) whenever returning from Alipay unpaid
  // across cold reloads, BFCache restores (pageshow), and mobile App-switch returns (visibilitychange).
  useEffect(() => {
    const redirectToPendingOrders = () => {
      setOrderManageSubTab('pending');
      setRoute('manage');
      if (`${window.location.pathname}${window.location.search}` !== '/manage-orders?tab=pending') {
        window.history.replaceState({}, '', '/manage-orders?tab=pending');
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    };

    const checkReturnFromAlipay = (forceConsume = false) => {
      cleanupAlipayOverlay();
      if (window.location.pathname.toLowerCase().startsWith('/payment/alipay/return')) {
        return;
      }
      const pending = consumePendingAlipayReturn({ force: forceConsume });
      if (pending) {
        redirectToPendingOrders();
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      checkReturnFromAlipay(Boolean(event.persisted));
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        noteDocumentHiddenForAlipayReturn();
      } else if (document.visibilityState === 'visible') {
        cleanupAlipayOverlay();
        if (didReturnFromHiddenAlipayLaunch()) {
          checkReturnFromAlipay(true);
        }
      }
    };

    // Initial cold-mount check (handles non-BFCache browser Back without StrictMode race)
    if (
      !window.location.pathname.toLowerCase().startsWith('/payment/alipay/return') &&
      peekPendingAlipayReturn()
    ) {
      redirectToPendingOrders();
    }
    checkReturnFromAlipay(false);

    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (!authChecked) return;
    if (route === 'admin' && user?.role !== 'admin') {
      window.history.replaceState({}, '', '/');
      setRoute('store');
    }
  }, [authChecked, route, user]);

  useEffect(() => {
    const onPop = () => {
      const next = readRouteFromPath();
      if (next === 'admin' && user?.role !== 'admin') {
        window.history.replaceState({}, '', '/');
        setRoute('store');
        return;
      }
      if (next === 'manage') {
        setOrderManageSubTab(readOrderManageSubTabFromSearch());
      }
      setRoute(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [user]);

  const fetchCatalog = useCallback(async () => {
    try {
      const res = await api.getProducts();
      setProducts(res.products);
      setCatalogError(null);
      setSelectedProductId((prev) => {
        if (prev && res.products.some((p) => p.id === prev)) return prev;
        const firstInStock = res.products.find((p) => p.stockCount > 0);
        return firstInStock?.id ?? res.products[0]?.id ?? null;
      });
    } catch (err) {
      setCatalogError(
        err instanceof ApiError
          ? err.message
          : '商品列表加载失败，请稍后刷新重试'
      );
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    void fetchCatalog();
    api
      .getMe()
      .then((res) => setUser(res.user))
      .catch(() => setUser(null))
      .finally(() => setAuthChecked(true));
  }, [fetchCatalog]);

  useEffect(() => {
    let es: EventSource | null = null;
    let disposed = false;

    const closeStream = () => {
      if (es) {
        es.close();
        es = null;
      }
    };

    const connectStream = () => {
      if (disposed || es) return;
      const source = new EventSource('/api/stream/stock');
      source.addEventListener('stock', (evt) => {
        try {
          const payload = JSON.parse((evt as MessageEvent).data) as StockUpdateEvent;

          setProducts((prev) => {
            if (prev.length === 0) return prev;
            const patchMap = new Map(payload.products.map((p) => [p.id, p]));
            let hasNewOrStatusChange = false;

            const updated = prev
              .filter((prod) => {
                if (!patchMap.has(prod.id)) {
                  hasNewOrStatusChange = true;
                  return false;
                }
                return true;
              })
              .map((prod) => {
                const delta = patchMap.get(prod.id)!;
                if (delta.status !== prod.status) hasNewOrStatusChange = true;
                return {
                  ...prod,
                  stockCount: delta.stockCount,
                  soldCount: delta.soldCount,
                  status: delta.status,
                };
              })
              .filter((p) => p.status === 'active');

            const activeInPayload = payload.products.filter((p) => p.status === 'active').length;
            const hasCatalogMetadataChange =
              payload.reason === 'product_updated' ||
              payload.reason === 'batch_configured' ||
              payload.reason === 'products_batch_configured' ||
              payload.reason === 'product_created' ||
              payload.reason === 'product_deleted' ||
              payload.reason === 'products_batch_deleted';
            if (activeInPayload !== updated.length || hasNewOrStatusChange || hasCatalogMetadataChange) {
              void fetchCatalog();
            }
            return updated;
          });

          if (payload.type === 'stock_delta') {
            setFlashTick((t) => t + 1);
          }
        } catch {
          // Ignore malformed frame
        }
      });
      es = source;
    };

    // Proactively close EventSource before leaving for Alipay so browser BFCache works reliably
    const onBeforeAlipayNavigate = () => closeStream();
    const onPageHide = () => closeStream();
    const onPageShow = () => {
      if (!es) {
        connectStream();
        void fetchCatalog();
      }
    };
    const onLaunchCancelled = () => connectStream();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && !es) {
        connectStream();
      }
    };

    connectStream();
    window.addEventListener(BEFORE_ALIPAY_NAVIGATE_EVENT, onBeforeAlipayNavigate);
    window.addEventListener(ALIPAY_LAUNCH_CANCELLED_EVENT, onLaunchCancelled);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      closeStream();
      window.removeEventListener(BEFORE_ALIPAY_NAVIGATE_EVENT, onBeforeAlipayNavigate);
      window.removeEventListener(ALIPAY_LAUNCH_CANCELLED_EVENT, onLaunchCancelled);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchCatalog]);

  const categories = useMemo(() => {
    const unique = Array.from(new Set(products.map((p) => p.category)));
    return ['全部', ...unique];
  }, [products]);

  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      const catOk = selectedCategory === '全部' || p.category === selectedCategory;
      return catOk && matchesFuzzyQuery(p, searchQuery);
    });
  }, [products, selectedCategory, searchQuery]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) ?? null,
    [products, selectedProductId]
  );

  const totalAvailableKeys = useMemo(
    () => products.reduce((sum, p) => sum + p.stockCount, 0),
    [products]
  );
  const inStockSkuCount = useMemo(
    () => products.filter((p) => p.stockCount > 0).length,
    [products]
  );

  const handleLogout = async () => {
    await api.logout().catch(() => {});
    setUser(null);
    if (route === 'admin') {
      window.history.replaceState({}, '', '/');
      setRoute('store');
    }
  };

  useEffect(() => {
    if (route !== 'store') {
      setMobileCheckoutOpen(false);
    }
  }, [route]);

  useEffect(() => {
    if (!mobileCheckoutOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileCheckoutOpen(false);
    };
    const isNarrowViewport = window.matchMedia('(max-width: 900px)').matches;
    const prevOverflow = document.body.style.overflow;
    if (isNarrowViewport) {
      document.body.style.overflow = 'hidden';
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (isNarrowViewport) {
        document.body.style.overflow = prevOverflow;
      }
    };
  }, [mobileCheckoutOpen]);

  const showMobileBuyBar = route === 'store' && Boolean(selectedProduct);
  const selectedSoldOut = selectedProduct ? selectedProduct.stockCount <= 0 : true;

  return (
    <div className={`kv-shell ${showMobileBuyBar ? 'has-mobile-buybar' : ''}`}>
      <TopBar
        activeRoute={route === 'alipay_return' ? 'orders' : route}
        onNavigate={(next) => navigate(next)}
        user={user}
        onOpenAuth={() => setAuthModalOpen(true)}
        onOpenChangePassword={user ? () => setChangePwdModalOpen(true) : undefined}
        onLogout={handleLogout}
      />

      <main className="kv-main">
        <div className="kv-container kv-page-stage">
          {route === 'store' && (
            <>
              <StockTickerBar
                totalAvailableKeys={totalAvailableKeys}
                inStockSkuCount={inStockSkuCount}
                activeSkuCount={products.length}
                flashTick={flashTick}
              />

              {catalogError && (
                <div className="kv-alert kv-alert-error" style={{ flexShrink: 0 }}>
                  {catalogError}
                </div>
              )}

              <div className="kv-counter-grid">
                <section className="kv-panel kv-sku-panel" aria-label="卡密商品规格与库存余额列表">
                  <div className="kv-sku-header">
                    <div className="kv-sku-header-top">
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                        <span className="kv-panel-title">在售卡密规格与实时库存余额</span>
                        <span className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                          {filteredProducts.length} / {products.length} 项
                        </span>
                      </div>

                      <div className="kv-search-wrap">
                        <svg
                          className="kv-search-icon"
                          viewBox="0 0 20 20"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          aria-hidden="true"
                        >
                          <circle cx="9" cy="9" r="6" />
                          <path d="M13.8 13.8L17.5 17.5" strokeLinecap="round" />
                        </svg>
                        <input
                          type="search"
                          className="kv-search-input"
                          placeholder="模糊搜索名称、SKU、分类或金额..."
                          aria-label="模糊搜索在售卡密"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                        />
                        {searchQuery && (
                          <button
                            type="button"
                            className="kv-search-clear"
                            onClick={() => setSearchQuery('')}
                          >
                            清除
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="kv-filter-row">
                      {categories.map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`kv-filter-btn ${selectedCategory === cat ? 'is-active' : ''}`}
                          onClick={() => setSelectedCategory(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="kv-spec-list">
                    {loadingCatalog ? (
                      <div className="kv-panel-body" style={{ color: 'var(--kv-ink-muted)' }}>
                        正在加载商品列表...
                      </div>
                    ) : filteredProducts.length === 0 ? (
                      <div
                        className="kv-panel-body"
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'flex-start',
                          gap: 10,
                          color: 'var(--kv-ink-secondary)',
                        }}
                      >
                        <span>
                          {searchQuery.trim()
                            ? `未找到与「${searchQuery.trim()}」匹配的在售卡密规格。`
                            : '当前分类暂无在售规格，请切换其他分类或稍后刷新查看。'}
                        </span>
                        {(searchQuery.trim() || selectedCategory !== '全部') && (
                          <button
                            type="button"
                            className="kv-btn kv-btn-subtle kv-btn-sm"
                            onClick={() => {
                              setSearchQuery('');
                              setSelectedCategory('全部');
                            }}
                          >
                            重置筛选与搜索
                          </button>
                        )}
                      </div>
                    ) : (
                      filteredProducts.map((prod) => (
                        <ProductSpecRow
                          key={prod.id}
                          product={prod}
                          selected={prod.id === selectedProductId}
                          flashTick={flashTick}
                          onSelect={(p) => {
                            if (p.id === selectedProductId && window.matchMedia('(max-width: 900px)').matches) {
                              setMobileCheckoutOpen(true);
                            } else {
                              setSelectedProductId(p.id);
                            }
                          }}
                        />
                      ))
                    )}
                  </div>
                </section>

                <div
                  className={`kv-checkout-drawer-backdrop ${mobileCheckoutOpen ? 'is-open' : ''}`}
                  aria-hidden="true"
                  onClick={() => setMobileCheckoutOpen(false)}
                />
                <div className={`kv-checkout-drawer ${mobileCheckoutOpen ? 'is-open' : ''}`}>
                  <CheckoutPanel
                    product={selectedProduct}
                    user={user}
                    onOpenAuth={() => {
                      setMobileCheckoutOpen(false);
                      setAuthModalOpen(true);
                    }}
                    onRefreshCatalog={() => void fetchCatalog()}
                    onGoPendingOrders={() => goOrderManage('pending')}
                    onMobileClose={() => setMobileCheckoutOpen(false)}
                    onStepChange={setCheckoutStep}
                  />
                </div>
              </div>

              {selectedProduct && (
                <div className="kv-mobile-buybar" role="region" aria-label="快捷下单栏">
                  <div className="kv-mobile-buybar-info">
                    <div className="kv-mobile-buybar-name">{selectedProduct.name}</div>
                    <div className="kv-mobile-buybar-meta">
                      <span className="kv-mobile-buybar-price">
                        {formatYuan(selectedProduct.priceCents)}
                      </span>
                      <span
                        className="mono"
                        style={{
                          color: selectedSoldOut ? 'var(--kv-led-off)' : 'var(--kv-led-ok)',
                        }}
                      >
                        {selectedSoldOut
                          ? '余额不足'
                          : `余 ${selectedProduct.stockCount} ${productTypeUnit(selectedProduct.productType)}`}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`kv-btn kv-mobile-buybar-cta ${
                      checkoutStep !== 'form' || !selectedSoldOut ? 'kv-btn-primary' : 'kv-btn-subtle'
                    }`}
                    onClick={() => setMobileCheckoutOpen(true)}
                  >
                    {checkoutStep === 'pending_payment'
                      ? '查看待支付订单'
                      : checkoutStep === 'delivered'
                        ? '查看已发卡密'
                        : selectedSoldOut
                          ? '到货提醒'
                          : user || siteConfig.allowGuestCheckout
                            ? '立即下单'
                            : '登录下单'}
                  </button>
                </div>
              )}
            </>
          )}

          {route === 'orders' && <OrderLookupView user={user} />}

          {route === 'manage' && (
            <OrderManageView
              user={user}
              subTab={orderManageSubTab}
              onSubTabChange={(nextSub) => goOrderManage(nextSub)}
              onOpenAuth={() => setAuthModalOpen(true)}
              onGoStore={() => navigate('store')}
              onRefreshCatalog={() => void fetchCatalog()}
            />
          )}

          {route === 'alipay_return' && (
            <AlipayReturnPage
              onGoStore={() => navigate('store')}
              onGoLookup={() => navigate('orders')}
              onGoOrderManage={(subTab) => goOrderManage(subTab)}
              onRefreshCatalog={fetchCatalog}
            />
          )}

          {route === 'admin' && authChecked && user?.role === 'admin' && (
            <Suspense
              fallback={
                <div className="kv-panel">
                  <div className="kv-panel-body" style={{ color: 'var(--kv-ink-muted)' }}>
                    正在按需加载运营控制台模块...
                  </div>
                </div>
              }
            >
              <LazyAdminDashboard
                admin={user}
                onCatalogMutated={() => void fetchCatalog()}
                onSiteConfigMutated={(next) => setConfigDirectly(next)}
              />
            </Suspense>
          )}
        </div>
      </main>

      {authModalOpen && (
        <AuthModal
          onClose={() => setAuthModalOpen(false)}
          onSuccess={(u) => {
            setUser(u);
            setAuthModalOpen(false);
            if (u.role === 'admin') {
              setSiteNoticeOpen(false);
              navigate('admin', u);
            }
          }}
        />
      )}

      {changePwdModalOpen && user && (
        <ChangePasswordModal onClose={() => setChangePwdModalOpen(false)} />
      )}

      <SiteNoticeModal
        open={siteNoticeOpen && route !== 'admin' && route !== 'alipay_return'}
        onClose={() => setSiteNoticeOpen(false)}
      />

      <TweaksPanel />
    </div>
  );
}
