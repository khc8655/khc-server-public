import type { QueryClient } from '@tanstack/react-query';
import {
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  redirect,
  useRouterState,
  type RouterHistory,
} from '@tanstack/react-router';
import { meQueryOptions } from '../data/queries';
import { ApiError } from '../data/client';
import { safeRedirectTarget, setSessionExpiredHandler } from '../data/session';
import AppShell from './AppShell';
import LoginPage from '../pages/LoginPage';
import OverviewPage from '../pages/OverviewPage';
import HubsPage from '../pages/HubsPage';
import HubOverviewPage from '../pages/HubOverviewPage';
import HubOpsPage from '../pages/HubOpsPage';
import AppPage from '../pages/AppPage';
import WireGuardPage from '../apps/wireguard/page';
import SitesPage from '../apps/caddy/page';
import SettingsPage from '../pages/SettingsPage';
import HubSettingsPage from '../apps/node-settings/page';
import { NotFoundPage } from '../pages/GlobalPages';
import { lazyRouteComponent } from '@tanstack/react-router';

export interface RouterContext {
  queryClient: QueryClient;
}

/** 登录页与组件样例页不套外壳；其余页面统一使用 AppShell。 */
function RootLayout() {
  // 以「已渲染完成的位置」判定是否套外壳：跳转进行中 Outlet 仍渲染旧页面，
  // 若按目标地址提前摘掉外壳，旧页面会在没有 Toast 等 Provider 的情况下渲染一帧并报错
  // （会话过期跳回登录页、退出登录都会经过这一步）。
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  if (pathname === '/login' || pathname.startsWith('/dev/gallery')) return <Outlet />;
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

async function requireSession({
  context,
  location,
}: {
  context: RouterContext;
  location: { href: string };
}) {
  try {
    // 缓存过期时后台复核：会话已失效会走 apiRequest 的 401 统一出口跳回登录页（S-01）。
    await context.queryClient.ensureQueryData({ ...meQueryOptions(), revalidateIfStale: true });
  } catch (error) {
    // 只有明确的 401 才视为未登录；网络错误 / 5xx 留在原页，由外壳展示「无法连接控制面」并可重试。
    if (!(error instanceof ApiError && error.status === 401)) return;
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
  component: OverviewPage,
  beforeLoad: requireSession,
});

const hubsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs',
  component: HubsPage,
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
  component: HubOverviewPage,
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
  component: AppPage,
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
  }),
});

const hubWireguardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/wireguard',
  component: WireGuardPage,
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
  component: HubOpsPage,
  beforeLoad: requireSession,
});

const hubSitesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/hubs/$hubId/sites',
  component: SitesPage,
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): {
    drawer?: string;
    upstream?: string;
    peer?: string;
    tab?: string;
  } => ({
    drawer: typeof search.drawer === 'string' ? search.drawer : undefined,
    upstream: typeof search.upstream === 'string' ? search.upstream : undefined,
    peer: typeof search.peer === 'string' ? search.peer : undefined,
    tab: typeof search.tab === 'string' ? search.tab : undefined,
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
  component: HubSettingsPage,
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
  }),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsPage,
  beforeLoad: requireSession,
  validateSearch: (search: Record<string, unknown>): { tab?: string; drawer?: string } => ({
    tab: typeof search.tab === 'string' ? search.tab : undefined,
    drawer: typeof search.drawer === 'string' ? search.drawer : undefined,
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

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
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
    // B1：401 会话过期时清空全部查询缓存（含内存中的 WG 私钥与日志），避免退出后仍驻留内存。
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
