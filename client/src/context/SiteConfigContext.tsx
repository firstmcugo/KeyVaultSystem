import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { SiteConfigDTO } from '../../../shared/types';
import { api } from '../api/client';

export const DEFAULT_SITE_CONFIG: SiteConfigDTO = {
  siteNoticeEnabled: true,
  siteNoticeTitle: '购前须知与售后说明',
  siteNoticeItems: [
    '本站售卖卡密或成品号，一旦售出概不退款，卡密认证失败可重复使用。',
    '购买成功后订单显示卡密和认证网址，进入认证网址查看认证步骤。',
    '有售后需求点击主页售后按钮。',
  ],
  supportLabel: 'Telegram 客服群组',
  supportUrl: 'https://t.me/+nY9yTVnUnt03NDZl',
  cardKeyUsageUrl: 'https://www.geminipass.si',
  sheerIdVideoUrl: '/videos/student-sheerid-guide.mp4',
  allowGuestCheckout: true,
  maxPendingOrdersPerUser: 2,
  maxPendingOrdersPerIp: 3,
  updatedBy: null,
  updatedAt: null,
};

interface SiteConfigContextValue {
  config: SiteConfigDTO;
  loaded: boolean;
  refreshConfig: () => Promise<void>;
  setConfigDirectly: (next: SiteConfigDTO) => void;
}

const SiteConfigContext = createContext<SiteConfigContextValue>({
  config: DEFAULT_SITE_CONFIG,
  loaded: false,
  refreshConfig: async () => {},
  setConfigDirectly: () => {},
});

export function SiteConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<SiteConfigDTO>(DEFAULT_SITE_CONFIG);
  const [loaded, setLoaded] = useState(false);

  const refreshConfig = useCallback(async () => {
    try {
      const res = await api.getSiteConfig();
      if (res?.config) {
        setConfig(res.config);
      }
    } catch {
      // Keep default/previous config gracefully if offline or reloading
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refreshConfig();
  }, [refreshConfig]);

  return (
    <SiteConfigContext.Provider
      value={{
        config,
        loaded,
        refreshConfig,
        setConfigDirectly: setConfig,
      }}
    >
      {children}
    </SiteConfigContext.Provider>
  );
}

export function useSiteConfig(): SiteConfigContextValue {
  return useContext(SiteConfigContext);
}
