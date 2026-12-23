import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { clearPersistedQueryCache } from '../data/queryPersistence';
import type { IconName } from '../ui/icons';
import {
  CommandPalette,
  ErrorNoticeContextProvider,
  ErrorNoticeHost,
  errorNoticeFrom,
  pushErrorNotice,
  HubBar,
  InlineError,
  Sidebar,
  ToastContextProvider,
  ToastHost,
  Topbar,
  type Crumb,
  type HubBarProps,
  type SidebarHub,
  type SidebarNavItem,
  type ErrorNotice,
  type ErrorNoticeApi,
  type ErrorNoticeItem,
  type ToastState,
} from '../ui';
import {
  hubsQueryOptions,
  hubQueryOptions,
  meQueryOptions,
} from '../data/queries';
import { logout, logoutAll } from '../data/auth';
import { ApiError } from '../data/client';
import { getAppMeta } from '../apps/registry';
import {
  matchHubPath,
  paths,
  sectionTitleKey,
} from '../registry/routes';
import { zh, fmt } from '../i18n/zh';
import { useTheme } from './theme';
import {
  HubBarRefreshControl,
  HubChannelsProvider,
  HubReadOnlyNotice,
  useConnectionIndicator,
} from './HubChannelsProvider';
import { BatchAgentUpgradeProvider } from './BatchAgentUpgradeProvider';
import { TaskCenter } from './TaskCenter';
import { TotpDrawer } from './TotpDrawer';

/** 全局外壳：左侧固定控制台 + 节点直达列表；右侧单行清爽工作区。 */
/**
 * 节点栏 + 连接指示：HubBar 本身不读 context（它是 ui/ 里的通用组件），
 * 由这里取好数据传下去（P-4 A）。
 */
function HubBarWithConnection(props: Omit<HubBarProps, 'connection' | 'right'>) {
  const connection = useConnectionIndicator();
  return <HubBar {...props} connection={connection} right={<HubBarRefreshControl />} />;
}

/**
 * S-01：会话校验失败但不是 401（断网 / 5xx）时不跳登录页，留在原页提示并可重试。
 */
function ControlPlaneError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (!error || (error instanceof ApiError && error.status === 401)) return null;
  return (
    <div className="ui-shell-conn-error">
      <InlineError
        message={`${zh.errors.controlPlaneTitle} · ${zh.errors.controlPlaneHint}`}
        onRetry={onRetry}
      />
    </div>
  );
}

export default function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const theme = useTheme();
  const me = useQuery(meQueryOptions());
  // 冷启动与 /auth/me 并行拉取 /nodes，减少一次串行边缘往返（401 由全局处理器统一接管，#227）
  const hubsQuery = useQuery({ ...hubsQueryOptions(), enabled: !me.isError });

  const match = matchHubPath(pathname);
  const hubId = match?.hubId ?? '';
  // 工作区内由 HubChannelsProvider 的 /overview 统一回填 ['hubs', hubId]，此处不再单独发起 /nodes/:id。
  const hubQuery = useQuery({
    ...hubQueryOptions(hubId),
    enabled: false,
  });

  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);
  const [notices, setNotices] = useState<ErrorNoticeItem[]>([]);
  const noticeSeq = useRef(0);
  const dismissNotice = useCallback(
    (id: number) => setNotices((prev) => prev.filter((item) => item.id !== id)),
    [],
  );

  useEffect(() => {
    setMobileOpen(false);
    // 错误提示跟随页面：离开当前页即清除，避免把上一页的失败带到下一页。
    setNotices([]);
  }, [pathname]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const hubs = hubsQuery.data ?? [];
  const sidebarHubs: SidebarHub[] = hubs.map((hub) => ({
    id: hub.id,
    name: hub.name,
    status: hub.status,
    meta: zh.status[hub.status],
  }));
  const activeHub: SidebarHub | null = match
    ? hubQuery.data
      ? {
          id: hubQuery.data.id,
          name: hubQuery.data.name,
          status: hubQuery.data.status,
          meta: zh.status[hubQuery.data.status],
        }
      : (sidebarHubs.find((hub) => hub.id === hubId) ?? null)
    : null;

  // 全局侧栏导航（3 项）：概览 / 节点 / 设置；节点直达列表在下方
  const globalItems: SidebarNavItem[] = [
    {
      key: 'overview',
      label: zh.nav.overview,
      href: paths.overview,
      icon: 'home',
      active: !match && pathname === paths.overview,
    },
    {
      key: 'hubs',
      label: zh.nav.hubs,
      href: paths.hubs,
      icon: 'server',
      active: pathname === paths.hubs,
    },
    {
      key: 'settings',
      label: zh.nav.settings,
      href: paths.settings,
      icon: 'settings',
      active: pathname === paths.settings,
    },
  ];

  // 节点层一级导航（5 项）：按需展示「网络」（WireGuard 或端口转发配置存在时显示）。
  // 判定只用 D1 summary，summary 未到达时暂不隐藏避免导航闪烁。
  const hubSummary =
    hubQuery.data?.summary ?? hubs.find((hub) => hub.id === hubId)?.summary;
  const showNetwork =
    match?.section === 'wireguard' ||
    !hubSummary ||
    hubSummary.mode === 'wg' ||
    (hubSummary.peers ?? 0) > 0 ||
    (hubSummary.forwards ?? 0) > 0;
  const hubPrimaryTabs: SidebarNavItem[] = useMemo(() => {
    if (!hubId) return [];
    const section = match?.section ?? null;
    return [
      {
        key: 'hubOverview',
        label: zh.nav.hubOverview,
        href: paths.hub(hubId),
        icon: 'home',
        active: Boolean(match) && !section && !match?.app,
      },
      {
        key: 'sites',
        label: zh.nav.sites,
        href: paths.hubSection(hubId, 'sites'),
        icon: 'globe',
        active: section === 'sites',
      },
      ...(showNetwork
        ? [
            {
              key: 'wireguard',
              label: zh.nav.wireguard,
              href: paths.hubSection(hubId, 'wireguard'),
              icon: 'users' as const,
              active: section === 'wireguard',
            },
          ]
        : []),
      {
        key: 'ops',
        label: zh.nav.ops,
        href: paths.hubSection(hubId, 'ops'),
        icon: 'terminal',
        active: section === 'ops',
      },
      {
        key: 'hubSettings',
        label: zh.nav.hubSettings,
        href: paths.hubSection(hubId, 'settings'),
        icon: 'settings',
        active: section === 'settings' || Boolean(match?.app),
      },
    ];
  }, [hubId, match, showNetwork]);

  const crumbs: Crumb[] = useMemo(() => {
    if (match) {
      const nodeName =
        hubQuery.data?.name ??
        hubs.find((hub) => hub.id === match.hubId)?.name ??
        match.hubId;
      const base: Crumb[] = [
        { label: zh.nav.console, href: paths.overview },
        { label: nodeName, href: paths.hub(match.hubId) },
      ];
      if (match.app) {
        const meta = getAppMeta(match.app);
        return [...base, { label: meta.title ?? match.app }];
      }
      if (match.section) {
        return [...base, { label: zh.nav[sectionTitleKey[match.section]] }];
      }
      return [...base, { label: zh.nav.hubOverview }];
    }
    if (pathname === paths.hubs) return [{ label: zh.nav.console, href: paths.overview }, { label: zh.nav.hubs }];
    if (pathname === paths.settings) return [{ label: zh.nav.console, href: paths.overview }, { label: zh.nav.settings }];
    return [{ label: zh.nav.console }];
  }, [hubQuery.data?.name, hubs, match, pathname]);

  const paletteGroups = useMemo(() => {
    const targetHub =
      (hubId ? hubs.find((hub) => hub.id === hubId) : undefined) ?? hubs[0] ?? null;
    const nodeSectionItems = hubs.flatMap((hub) => [
      {
        id: `nav:${paths.hubSection(hub.id, 'sites')}`,
        label: `${hub.name} · ${zh.nav.sites}`,
        scope: zh.nav.hubSections,
        keywords: `${hub.name} sites caddy 站点`,
        icon: 'globe' as IconName,
      },
      {
        id: `nav:${paths.hubSection(hub.id, 'wireguard')}`,
        label: `${hub.name} · ${zh.nav.wireguard}`,
        scope: zh.nav.hubSections,
        keywords: `${hub.name} wireguard wg peer 网络`,
        icon: 'shield' as IconName,
      },
      {
        id: `nav:${paths.hubSection(hub.id, 'ops')}`,
        label: `${hub.name} · ${zh.nav.ops}`,
        scope: zh.nav.hubSections,
        keywords: `${hub.name} ops 运维`,
        icon: 'terminal' as IconName,
      },
      {
        id: `nav:${paths.hubSection(hub.id, 'settings')}`,
        label: `${hub.name} · ${zh.nav.hubSettings}`,
        scope: zh.nav.hubSections,
        keywords: `${hub.name} settings 设置`,
        icon: 'settings' as IconName,
      },
    ]);

    const perNodeQuickActions = hubs.flatMap((hub) => [
      {
        id: `action:site.create:${hub.id}`,
        label: `${hub.name} · ${zh.actions['site.create']}`,
        scope: hub.name,
        keywords: `${hub.name} 新建站点 添加站点 site`,
        icon: 'plus' as IconName,
      },
      {
        id: `action:peer.create:${hub.id}`,
        label: `${hub.name} · ${zh.actions['peer.create']}`,
        scope: hub.name,
        keywords: `${hub.name} 添加 peer wireguard`,
        icon: 'plus' as IconName,
      },
    ]);
    // 把当前节点（或首个节点）排在前面，其余节点通过搜索展开（CommandGroup limit）。
    const orderedQuickActions = targetHub
      ? [
          ...perNodeQuickActions.filter((item) => item.id.endsWith(`:${targetHub.id}`)),
          ...perNodeQuickActions.filter((item) => !item.id.endsWith(`:${targetHub.id}`)),
        ]
      : perNodeQuickActions;

    return [
      {
        title: zh.nav.hubs,
        limit: 8,
        items: hubs.map((hub) => ({
          id: `hub:${hub.id}`,
          label: hub.name,
          scope: zh.nav.hubOverview,
          keywords: `${hub.name} ${hub.domain ?? ''} ${hub.endpoint}`,
          icon: 'server' as IconName,
        })),
      },
      ...(nodeSectionItems.length > 0
        ? [
            {
              title: zh.nav.hubSections,
              limit: 4,
              items: nodeSectionItems,
            },
          ]
        : []),
      {
        title: zh.nav.overview,
        items: [
          { id: `nav:${paths.overview}`, label: zh.nav.overview, icon: 'home' as IconName },
          { id: `nav:${paths.hubs}`, label: zh.nav.hubs, icon: 'server' as IconName },
          { id: `nav:${paths.settings}`, label: zh.nav.settings, icon: 'settings' as IconName },
          {
            id: 'nav:/settings?tab=certs',
            label: `${zh.nav.settings} · ${zh.nav.certs}`,
            keywords: '证书 certs',
            icon: 'shield' as IconName,
          },
          {
            id: 'nav:/settings?tab=cf-dns',
            label: `${zh.nav.settings} · Cloudflare DNS`,
            keywords: 'cloudflare dns 域名',
            icon: 'globe' as IconName,
          },
        ],
      },
      {
        title: zh.nav.quickActions,
        limit: 4,
        items: [
          {
            id: 'action:hub.create',
            label: zh.actions['hub.create'],
            scope: zh.nav.hubs,
            icon: 'plus' as IconName,
          },
          {
            id: 'action:cert.create',
            label: zh.actions['cert.create'],
            scope: zh.nav.certs,
            icon: 'plus' as IconName,
          },
          ...orderedQuickActions,
        ],
      },
    ];
  }, [hubId, hubs]);

  async function handleLogout() {
    try {
      await logout();
    } finally {
      void queryClient.cancelQueries();
      clearPersistedQueryCache();
      queryClient.clear();
      await router.navigate({ href: paths.login });
    }
  }

  async function handleLogoutAll() {
    try {
      await logoutAll();
    } finally {
      void queryClient.cancelQueries();
      clearPersistedQueryCache();
      queryClient.clear();
      await router.navigate({ href: paths.login });
    }
  }

  const handleSelectHub = useCallback(
    (nextHubId: string) => {
      if (match?.section) {
        void router.navigate({ href: paths.hubSection(nextHubId, match.section) });
        return;
      }
      void router.navigate({ href: paths.hub(nextHubId) });
    },
    [match?.section, router],
  );

  const toastApi = useMemo(
    () => ({
      show: (next: ToastState) => setToast(next),
    }),
    [],
  );

  const errorNoticeApi = useMemo<ErrorNoticeApi>(() => {
    const show = (notice: ErrorNotice) => {
      noticeSeq.current += 1;
      const id = noticeSeq.current;
      setNotices((prev) => pushErrorNotice(prev, notice, id));
    };
    return {
      show,
      showError: (error: unknown, title: string) => show(errorNoticeFrom(error, title)),
    };
  }, []);

  const controlPlaneError = me.isError ? (
    <ControlPlaneError error={me.error} onRetry={() => void me.refetch()} />
  ) : null;

  // 顶栏任务入口只在节点上下文渲染：全局页没有节点就没有数据源，隐藏而不是留一个禁用死按钮。
  const topbar = (taskEntry?: ReactNode) => (
    <Topbar
      crumbs={crumbs}
      onOpenPalette={() => setPaletteOpen(true)}
      theme={theme.mode}
      onThemeChange={theme.setMode}
      accent={theme.accent}
      onAccentChange={theme.setAccent}
      userName={me.data?.user.name}
      onLogout={() => void handleLogout()}
      onLogoutAll={() => void handleLogoutAll()}
      onOpenTotp={() => setTotpOpen(true)}
      onOpenMenu={() => setMobileOpen(true)}
      taskEntry={taskEntry}
    />
  );

  return (
    <ToastContextProvider value={toastApi}>
      <ErrorNoticeContextProvider value={errorNoticeApi}>
      <BatchAgentUpgradeProvider>
      <div className="ui-shell">
        <Sidebar
          variant="global"
          brand={zh.app.name}
          nav={globalItems}
          hubs={sidebarHubs}
          activeHub={activeHub}
          hubsHref={paths.overview}
          allHubsLabel={fmt(zh.nav.allHubs, { count: hubs.length })}
          backLabel={zh.nav.backToConsole}
          groupLabel={zh.nav.groupHubs}
          onSelectHub={handleSelectHub}
          onCreateHub={() => void router.navigate({ href: '/hubs?create=1' })}
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
        />
        <div className="ui-main">
          {match ? (
            <HubChannelsProvider hubId={hubId} pathname={pathname}>
              {topbar(<TaskCenter />)}
              <HubBarWithConnection
                activeHub={activeHub}
                hubs={sidebarHubs}
                items={hubPrimaryTabs}
                onSelectHub={handleSelectHub}
              />
              <div className="ui-content ui-hub-content">
                {controlPlaneError}
                <HubReadOnlyNotice />
                {children}
              </div>
            </HubChannelsProvider>
          ) : (
            <>
              {topbar(<TaskCenter />)}
              <main className="ui-content">
                {controlPlaneError}
                {children}
              </main>
            </>
          )}
        </div>
        <CommandPalette
          open={paletteOpen}
          groups={paletteGroups}
          onClose={() => setPaletteOpen(false)}
          onSelect={(id) => {
            if (id.startsWith('hub:')) {
              void router.navigate({ href: paths.hub(id.slice(4)) });
              return;
            }
            if (id.startsWith('nav:')) {
              void router.navigate({ href: id.slice(4) });
              return;
            }
            if (id === 'action:hub.create') {
              void router.navigate({ href: '/hubs?create=1' });
              return;
            }
            if (id === 'action:cert.create') {
              void router.navigate({ href: '/settings?tab=certs&drawer=issue' });
              return;
            }
            if (id.startsWith('action:site.create:')) {
              const target = id.slice('action:site.create:'.length);
              void router.navigate({ href: `${paths.hubSection(target, 'sites')}?drawer=site:new` });
              return;
            }
            if (id.startsWith('action:peer.create:')) {
              const target = id.slice('action:peer.create:'.length);
              void router.navigate({ href: `${paths.hubSection(target, 'wireguard')}?drawer=new` });
            }
          }}
        />
        <TotpDrawer
          open={totpOpen}
          enabled={Boolean(me.data?.totpEnabled)}
          onClose={() => setTotpOpen(false)}
          onSessionRevoked={() => {
            setTotpOpen(false);
            void queryClient.cancelQueries();
            clearPersistedQueryCache();
            queryClient.clear();
            void router.navigate({ href: paths.login });
          }}
        />
      </div>
      <ToastHost toast={toast} onDismiss={dismissToast} />
      <ErrorNoticeHost notices={notices} onDismiss={dismissNotice} />
      </BatchAgentUpgradeProvider>
      </ErrorNoticeContextProvider>
    </ToastContextProvider>
  );
}
