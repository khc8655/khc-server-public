import type { QueryClient } from '@tanstack/react-query';
import {
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
  useRouterState,
  type RouterHistory,
} from '@tanstack/react-router';
import { hubsQueryOptions, meQueryOptions } from '../data/queries';
import { clearPersistedQueryCache } from '../data/queryPersistence';
import { ApiError } from '../data/client';
import { safeRedirectTarget, setSessionExpiredHandler } from '../data/session';
import { Skeleton } from '../ui';
import AppShell from './AppShell';
import LoginPage from '../pages/LoginPage';
import { NotFoundPage } from '../pages/GlobalPages';

export interface RouterContext {
  queryClient: QueryClient;
}

/** 登录页与组件样例页不套外壳；其余页面统一使用 AppShell。 */
function RootLayout() {
  // 以 matches 正在渲染的路由为准判断是否免套外壳（避免懒加载 `/` 时 resolvedLocation 滞后一帧导致 ToastProvider missing）。
  const isBare = useRouterState({
    select: (state) => {
      if (state.matches.length > 1) {
        return state.matches.some(
          (match) => match.routeId === '/login' || match.routeId.startsWith('/dev/gallery'),
        );
      }
      const pathname = (state.resolvedLocation ?? state.location).pathname;
      return pathname === '/login' || pathname.startsWith('/dev/gallery');
    },
  });
  if (isBare) return <Outlet />;
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFoundPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
  validateSearch: (search: Record<string, unknown>): { redirect?: string; expired?: boolean } => ({
    redirect: typeof search.redirect === 'string' ? safeRedirectTarget(search.redirect) : undefined,
    expired:
      search.expired === true || search.expired === 1 || search.expired === '1' || search.expired === 'true'
        ? true
        : undefined,
  }),
});

/** 按目标路径预加载路由 chunk，与 `/auth/me` 及 `/nodes` 并行消除冷启动串行瀑布（#232 R2）。 */
function preloadRouteChunkForPath(href: string): void {
  const pathname = href.split('?')[0]?.split('#')[0] ?? '/';
  if (pathname === '/') {
    void import('../pages/OverviewPage').catch(() => undefined);
    return;
  }
  if (pathname === '/hubs') {
    void import('../pages/HubsPage').catch(() => undefined);
    return;
  }
  if (pathname === '/settings') {
    void import('../pages/SettingsPage').catch(() => undefined);
    return;
  }
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'hubs' && parts[1]) {
    if (parts.length === 2) {
      void import('../pages/HubOverviewPage').catch(() => undefined);
    } else if (parts[2] === 'sites' || parts[2] === 'services' || parts[2] === 'certs') {
      void import('../apps/caddy/page').catch(() => undefined);
    } else if (parts[2] === 'wireguard' || parts[2] === 'peers' || parts[2] === 'forwards') {
      void import('../apps/wireguard/page').catch(() => undefined);
    } else if (parts[2] === 'ops') {
      void import('../pages/HubOpsPage').catch(() => undefined);
    } else if (parts[2] === 'settings') {
      void import('../apps/node-settings/page').catch(() => undefined);
    }
  }
}

async function requireSession({
  context,
  location,
}: {
  context: RouterContext;
  location: { href: string };
}) {
  // #232 R2：在等待 /auth/me 前并行发出 /nodes 预取与路由 chunk 预载（401 时由下方 catch 统一取消并清缓存）
  if (location?.href) {
    preloadRouteChunkForPath(location.href);
  }
  void context.queryClient.prefetchQuery(hubsQueryOptions()).catch(() => undefined);
  try {
    // 缓存过期时后台复核：会话已失效会走 apiRequest 的 401 统一出口跳回登录页（S-01）。
    await context.queryClient.ensureQueryData({ ...meQueryOptions(), revalidateIfStale: true });
  } catch (error) {
    // 只有明确的 401 才视为未登录；网络错误 / 5xx 留在原页，由外壳展示「无法连接控制面」并可重试。
    if (!(error instanceof ApiError && error.status === 401)) return;
    void context.queryClient.cancelQueries();
    clearPersistedQueryCache();
    context.queryClient.clear();
    const target = safeRedirectTarget(location?.href);
    throw redirect({
      to: '/login',
      ...(target ? { search: { redirect: target } } : {}),
    });
  }
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: lazyRouteComponent(() => import('../pages/OverviewPage')),
  beforeLoad: requireSession,
});

const hubsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs',
  component: lazyRouteComponent(() => import('../pages/HubsPage')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { create?: boolean } => ({
    create:
      search.create === true || search.create === 1 || search.create === '1' || search.create === 'true'
        ? true
        : undefined,
  }),
});

const hubOverviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId',
  component: lazyRouteComponent(() => import('../pages/HubOverviewPage')),
  beforeLoad: requireSession,
});

// 暗路由过渡：组件列表已迁入设置页「组件」分段（302 重定向避免书签 404）。
const hubAppsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/apps',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/hubs/$hubId/settings', params, search: { tab: 'components' } });
  },
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/apps/$app',
  component: lazyRouteComponent(() => import('../pages/AppPage')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
  }),
});

const hubWireguardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/wireguard',
  component: lazyRouteComponent(() => import('../apps/wireguard/page')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { drawer?: string } => ({
    drawer: typeof search.drawer === 'string' ? search.drawer : undefined,
  }),
});

// 暗路由过渡（ui-redesign ④）：/peers、/forwards 已并入内网穿透页。
// 采用 302 重定向而非直接删除，避免书签/外链 404；确认无引用后可在后续版本移除。
const hubPeersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/peers',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/hubs/$hubId/wireguard', params });
  },
});

const hubOpsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/ops',
  component: lazyRouteComponent(() => import('../pages/HubOpsPage')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { unit?: string; user?: string; seg?: string } => ({
    unit: typeof search.unit === 'string' ? search.unit : undefined,
    user: typeof search.user === 'string' ? search.user : undefined,
    seg: typeof search.seg === 'string' ? search.seg : undefined,
  }),
});

const hubSitesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/sites',
  component: lazyRouteComponent(() => import('../apps/caddy/page')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): {
    drawer?: string;
    upstream?: string;
    peer?: string;
    tab?: string;
    installed?: string;
    certId?: string;
  } => ({
    drawer: typeof search.drawer === 'string' ? search.drawer : undefined,
    upstream: typeof search.upstream === 'string' ? search.upstream : undefined,
    peer: typeof search.peer === 'string' ? search.peer : undefined,
    tab: typeof search.tab === 'string' ? search.tab : undefined,
    installed: typeof search.installed === 'string' ? search.installed : undefined,
    certId: typeof search.certId === 'string' ? search.certId : undefined,
  }),
});

const hubServicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/services',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/hubs/$hubId/sites', params });
  },
});

const hubForwardsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/forwards',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/hubs/$hubId/wireguard', params });
  },
});

// 暗路由过渡（ui-redesign ⑤）：节点证书页已并入应用页「证书」只读分段。
const hubCertsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/certs',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/hubs/$hubId/sites', params, search: { tab: 'certs' } });
  },
});

const hubSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/settings',
  component: lazyRouteComponent(() => import('../apps/node-settings/page')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
  }),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: lazyRouteComponent(() => import('../pages/SettingsPage')),
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): {
    tab?: string;
    drawer?: string;
    domains?: string;
    return?: string;
  } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
    drawer: typeof search.drawer === 'string' ? search.drawer : undefined,
    domains: typeof search.domains === 'string' ? search.domains : undefined,
    return: typeof search.return === 'string' ? search.return : undefined,
  }),
});

// 暗路由过渡（ui-redesign 路由总表 #6）：全局证书页已并入设置页「证书」Tab。
// 采用 302 重定向而非直接删除，避免书签/外链 404；确认无引用后可在后续版本移除。
const certsRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/certs',
  beforeLoad: () => {
    throw redirect({ to: '/settings', search: { tab: 'certs' } });
  },
});

const galleryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dev/gallery',
  component: lazyRouteComponent(() => import('../dev/gallery/GalleryPage')),
});

const baseRoutes = [
  loginRoute,
  indexRoute,
  hubsRoute,
  hubOverviewRoute,
  hubAppsRoute,
  appRoute,
  hubWireguardRoute,
  hubPeersRoute,
  hubOpsRoute,
  hubSitesRoute,
  hubServicesRoute,
  hubForwardsRoute,
  hubCertsRoute,
  hubSettingsRoute,
  settingsRoute,
  certsRedirectRoute,
];

const routeTree = rootRoute.addChildren(
  import.meta.env.DEV ? [...baseRoutes, galleryRoute] : baseRoutes,
);

function RoutePendingView() {
  return (
    <div className="ui-route-pending" aria-busy="true">
      <Skeleton width="28%" height={18} />
      <Skeleton width="100%" height={120} />
    </div>
  );
}

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  const isTestEnv = import.meta.env.MODE === 'test';
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPendingComponent: RoutePendingView,
    defaultPendingMs: isTestEnv ? 1000 : 160,
    defaultPendingMinMs: isTestEnv ? 0 : 180,
    ...(history ? { history } : {}),
  });
  // S-01：任意请求遇到会话过期（401）→ 清掉 ['auth','me'] → 带 redirect 与 expired 标记跳回 /login；
  // 登录成功后 LoginPage 按 redirect 回到原页面。并发的多个 401 只跳一次。
  let redirecting = false;
  setSessionExpiredHandler(() => {
    const location = router.state.location;
    if (redirecting || location.pathname === '/login') return;
    // 从未登录过（首次打开）交给 requireSession 的普通重定向，不提示「已过期」。
    if (queryClient.getQueryData(['auth', 'me']) === undefined) return;
    redirecting = true;
    // B1：401 会话过期时清空全部查询缓存与本地持久化缓存（含内存中的 WG 私钥与日志），避免退出后残留。
    void queryClient.cancelQueries();
    clearPersistedQueryCache();
    queryClient.clear();
    const target = safeRedirectTarget(location.href);
    void router
      .navigate({ to: '/login', search: { redirect: target, expired: true } })
      .finally(() => {
        redirecting = false;
      });
  });
  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
