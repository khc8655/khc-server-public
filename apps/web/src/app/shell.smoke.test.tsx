// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from './router';
import { PANEL_VERSION_LABEL } from '../version';

const PANEL_LABEL_TEXT = `面板 ${PANEL_VERSION_LABEL}`;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

let nodeSummary = { mode: 'caddy' as const, peers: null as number | null, sites: null, forwards: null as number | null };
let extraNodes: ReturnType<typeof buildNode>[] = [];

function buildNode(id = 'tyo-1', name = id) {
  return {
    id,
    name,
    endpoint: 'https://203.0.113.10:8880',
    tunnelEndpoint: null,
    liveEndpoint: null,
    domain: null,
    accessMode: 'domain' as const,
    tunnelId: null,
    allowInsecure: false,
    preferredRoute: 'direct' as const,
    status: 'online' as const,
    lastSeenAt: Math.floor(Date.now() / 1000),
    createdAt: 1,
    updatedAt: 2,
    summary: nodeSummary,
  };
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  nodeSummary = { mode: 'caddy', peers: null, sites: null, forwards: null };
  extraNodes = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [buildNode(), ...extraNodes] });
      if (url === '/api/v1/nodes/tyo-1') return json({ node: buildNode() });
      if (url === '/api/v1/nodes/tyo-1/overview' || url === '/api/v1/nodes/tyo-1/overview?force=1') {
        return json({
          node: buildNode(),
          reachable: true,
          route: 'direct',
          via: 'fetch',
          error: null,
          tls: { state: 'verified', endpoint: 'https://203.0.113.10:8880', detail: null, checkedAt: Math.floor(Date.now() / 1000) },
          state: { host: { hostname: 'hub' }, adapters: [], ports: [] },
          overview: {
            apps: { online: null, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
            peers: { enabled: false, online: null, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
            forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: 40, tlsState: 'verified' },
            host: { hostname: 'hub', os: 'Debian 12', kernel: '6.1.0', uptime: 3600, agentVersion: '0.6.3' },
            managedServices: [],
            failedUnits: [],
          },
        });
      }
      if (url === '/api/v1/certs') return json({ certificates: [] });
      if (url === '/api/v1/certs/expiring') return json({ checkedAt: Math.floor(Date.now() / 1000), expiringCerts: [] });
      if (url === '/api/v1/tunnels') return json({ tunnels: [] });
      if (url === '/api/v1/cf-dns/accounts') return json({ accounts: [] });
      if (url === '/api/v1/cf-dns/zones') return json({ zones: [] });
      if (url === '/api/v1/nodes/tyo-1/probe') {
        return json({
          probedAt: Math.floor(Date.now() / 1000),
          node: {
            id: 'tyo-1',
            reachable: true,
            route: 'direct',
            via: 'fetch',
            error: null,
            lastSeenAt: Math.floor(Date.now() / 1000),
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/state') {
        return json({
          reachable: true,
          route: 'direct',
          via: 'fetch',
          state: { host: { hostname: 'hub' }, adapters: [], ports: [] },
          error: null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({
          apps: [],
          adapters: [{ name: 'node-exporter', version: '1.8.2', api: 1 }],
          adaptersError: null,
        });
      }
      return json({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderRoute(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe('AppShell 与页面渲染', () => {
  it('节点列表页渲染外壳、页头与空状态', async () => {
    await renderRoute('/hubs');
    expect(await screen.findByRole('heading', { name: '节点' })).toBeTruthy();
    expect((await screen.findAllByText('tyo-1')).length).toBeGreaterThan(0);
    expect(screen.queryByText('控制面已连接')).toBeNull();
  });

  it('概览页渲染面板版本与节点卡片', async () => {
    await renderRoute('/');
    expect(await screen.findByText(PANEL_LABEL_TEXT)).toBeTruthy();
    expect((await screen.findAllByText('tyo-1')).length).toBeGreaterThan(0);
    expect(await screen.findByRole('heading', { name: '1 台节点全部在线' })).toBeTruthy();
  });

  it('概览页打开只发 /nodes + /certs/expiring + 按节点 /nodes/:id/probe，不再拉取 /certs', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    await renderRoute('/');
    expect(await screen.findByText(PANEL_LABEL_TEXT)).toBeTruthy();

    await waitFor(() => {
      const calls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(calls).toContain('/api/v1/nodes/tyo-1/probe');
      expect(calls).toContain('/api/v1/certs/expiring');
    });

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    const count = (target: string) => urls.filter((url) => url === target).length;
    expect(count('/api/v1/nodes/tyo-1/probe')).toBe(1);
    expect(count('/api/v1/certs/expiring')).toBe(1);
    expect(count('/api/v1/nodes')).toBe(1);
    expect(count('/api/v1/certs')).toBe(0);
    expect(urls.some((url) => url.includes('/state') || url.includes('/apps'))).toBe(false);
  });

  it('节点概况页单请求 /overview + 10s 快照，无 WG/转发时仅 4 Tab（无「网络」）', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    await renderRoute('/hubs/tyo-1');
    expect(await screen.findByRole('heading', { name: 'tyo-1' })).toBeTruthy();
    // 新 5-Tab 名称（无「对外服务」；无 WG 且 0 转发时隐藏「网络」）
    const topNav = document.querySelector('.ui-topnav-tabs') as HTMLElement;
    await waitFor(() => expect(topNav.textContent).toContain('主机'));
    expect(topNav.textContent).toContain('概况');
    expect(topNav.textContent).toContain('应用');
    expect(topNav.textContent).toContain('主机');
    expect(topNav.textContent).toContain('设置');
    expect(topNav.textContent).not.toContain('对外服务');
    expect(topNav.textContent).not.toContain('网络');

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls).toContain('/api/v1/nodes/tyo-1/overview');
      expect(urls).toContain('/api/v1/nodes/tyo-1/snapshot');
      expect(urls).not.toContain('/api/v1/nodes/tyo-1/state');
      expect(urls).not.toContain('/api/v1/certs');
      expect(urls.some((url) => url.includes('/live-ticket') || url.includes('/_live/'))).toBe(false);
    });
  });

  it('只有端口转发（caddy 模式且 forwards > 0）时「网络」Tab 出现', async () => {
    nodeSummary = { mode: 'caddy', peers: null, sites: null, forwards: 2 };
    await renderRoute('/hubs/tyo-1');
    expect(await screen.findByRole('heading', { name: 'tyo-1' })).toBeTruthy();
    const topNav = document.querySelector('.ui-topnav-tabs') as HTMLElement;
    expect(topNav.textContent).toContain('网络');
  });

  it('旧 /services 路由 302 到应用页，旧 /apps 路由 302 到设置页组件分段', async () => {
    const r1 = await renderRoute('/hubs/tyo-1/services');
    expect(await screen.findByRole('heading', { name: '应用' })).toBeTruthy();
    expect(r1.state.location.pathname).toBe('/hubs/tyo-1/sites');

    cleanup();
    const r2 = await renderRoute('/hubs/tyo-1/apps');
    expect(await screen.findByRole('heading', { name: '设置' })).toBeTruthy();
    expect(r2.state.location.pathname).toBe('/hubs/tyo-1/settings');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    expect((await screen.findAllByText('node-exporter')).length).toBeGreaterThan(0);
  });

  it('组件样例页不套外壳且无需登录', async () => {
    await renderRoute('/dev/gallery');
    expect(await screen.findByText('组件样例')).toBeTruthy();
  });

  it('手机导航抽屉点击「添加节点」跳转 /hubs?create=1 并弹出添加节点抽屉', async () => {
    const router = await renderRoute('/settings');
    await screen.findByRole('heading', { name: '设置' });
    fireEvent.click(screen.getByRole('button', { name: '打开导航' }));
    const createBtn = await screen.findByRole('button', { name: '添加节点' });
    fireEvent.click(createBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '添加节点' })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/hubs');
  });

  it('节点页顶栏右侧展示同步状态与「刷新状态」，点击同时强制刷新 /overview?force=1 与 /snapshot（不压内容区）', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    await renderRoute('/hubs/tyo-1');
    expect(await screen.findByRole('heading', { name: 'tyo-1' })).toBeTruthy();

    const hubContent = document.querySelector('.ui-hub-content') as HTMLElement;
    expect(hubContent.textContent).not.toContain('手动刷新');
    expect(hubContent.textContent).not.toContain('已停止自动刷新');

    await screen.findByText('v0.6.3');
    const refreshBtn = await screen.findByRole('button', { name: '刷新状态' });
    expect(refreshBtn.closest('.ui-topnav-status')).toBeTruthy();

    const beforeCount = fetchMock.mock.calls.length;
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      const tail = fetchMock.mock.calls.slice(beforeCount).map((call) => String(call[0]));
      expect(tail).toContain('/api/v1/nodes/tyo-1/overview?force=1');
      expect(tail).toContain('/api/v1/nodes/tyo-1/snapshot');
    });
  });

  it('手机宽度下连接状态与刷新改在内容区首行，且只有一份', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 639px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    await renderRoute('/hubs/tyo-1');
    const refreshBtn = await screen.findByRole('button', { name: '刷新状态' });
    expect(refreshBtn.closest('.ui-hub-status')).toBeTruthy();
    expect(document.querySelector('.ui-topnav-status')).toBeNull();
    expect(screen.getAllByRole('button', { name: '刷新状态' })).toHaveLength(1);
  });

  it('节点切换下拉列出全部节点，切换时保持当前子路由，并可返回全部概览', async () => {
    extraNodes = [buildNode('hub-2', 'node-2')];
    const router = await renderRoute('/hubs/tyo-1/ops');
    const switcher = await screen.findByRole('button', { name: '切换节点：tyo-1' });
    fireEvent.click(switcher);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /返回全部概览/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('menuitem', { name: /node-2/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/hubs/hub-2/ops'));

    fireEvent.click(await screen.findByRole('button', { name: '切换节点：node-2' }));
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /返回全部概览/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(await screen.findByRole('button', { name: '切换节点：全部节点' })).toBeTruthy();
  });

  it('节点下拉悬停或键盘聚焦节点时预热目标页，打开菜单的自动聚焦不预热', async () => {
    extraNodes = [buildNode('hub-2', 'node-2'), buildNode('hub-3', 'node-3')];
    const fetchMock = vi.mocked(globalThis.fetch);
    const requested = (path: string) => fetchMock.mock.calls.some((call) => String(call[0]) === path);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 150));

    await renderRoute('/settings');
    fireEvent.click(await screen.findByRole('button', { name: '切换节点：全部节点' }));
    const menu = await screen.findByRole('menu');
    await pause();
    // 首项 node-2 被自动聚焦，不能因此发请求
    expect(requested('/api/v1/nodes/hub-2/overview')).toBe(false);

    fireEvent.pointerEnter(within(menu).getByRole('menuitem', { name: /node-3/ }), { pointerType: 'mouse' });
    await waitFor(() => expect(requested('/api/v1/nodes/hub-3/overview')).toBe(true));

    fireEvent.focus(within(menu).getByRole('menuitem', { name: /tyo-1/ }));
    await waitFor(() => expect(requested('/api/v1/nodes/tyo-1/overview')).toBe(true));
  });

  it('节点子页的下拉预热同一子路由的数据', async () => {
    extraNodes = [buildNode('hub-2', 'node-2')];
    const fetchMock = vi.mocked(globalThis.fetch);
    await renderRoute('/hubs/tyo-1/sites');
    fireEvent.click(await screen.findByRole('button', { name: '切换节点：tyo-1' }));
    const menu = await screen.findByRole('menu');
    fireEvent.pointerEnter(within(menu).getByRole('menuitem', { name: /node-2/ }), { pointerType: 'mouse' });
    await waitFor(() =>
      expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain('/api/v1/nodes/hub-2/apps/caddy-site'),
    );
  });
});
