// @vitest-environment jsdom
/**
 * 节点概况页 smoke（U3）：
 * - 单请求 GET /api/v1/nodes/:id/overview（离线仍渲染 D1 部分；不再拉 /state、/apps/*、/certs）
 * - R2/R3 指标与首页节点卡片同源；502/down 标红进「需要处理」
 * - 保留「面板受管 failed 单元」与「系统自带单元失败」分离（PR #96/#97）
 * - 未装 WireGuard 时零 Peer/WireGuard 文案；四态完整
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import type { NodeOverviewData } from '@khc/contracts';
import { createAppRouter } from '../app/router';

const NOW = Math.floor(Date.now() / 1000);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const baseNode = {
  id: 'x86-2',
  name: 'x86-2',
  endpoint: 'https://hub.example.com',
  tunnelEndpoint: null,
  liveEndpoint: null,
  domain: 'hub.example.com',
  accessMode: 'domain' as const,
  tunnelId: null,
  allowInsecure: false,
  preferredRoute: 'direct' as const,
  status: 'online' as const,
  lastSeenAt: NOW,
  createdAt: 1,
  updatedAt: 2,
  summary: { mode: 'wg' as const, peers: 2, sites: { total: 1, disabled: 0 }, forwards: 1 },
};

let reachable = true;
let failedUnits: string[] = [];
let overviewStatus = 200;
let overviewPatch: Partial<NodeOverviewData> = {};
let accessMode: 'domain' | 'tunnel' | 'ip' = 'domain';
let nodeExpiresAt: string | null = null;
let nodeProvider: string | null = null;
let agentReleases: Array<{ version: string; url: string; sha256: string }> = [];
let requests: string[] = [];

function buildOverviewResponse() {
  const defaultOverview: NodeOverviewData = {
    apps: {
      online: 1,
      total: 1,
      issues: [],
      staticCount: 0,
      redirectCount: 0,
      items: [
        {
          name: 'blog',
          domain: 'blog.example.dev',
          url: 'https://blog.example.dev:8443',
          upstream: '10.99.0.2:8080',
          verdict: 'online',
          status: 200,
          error: null,
        },
      ],
    },
    peers: {
      enabled: true,
      online: 1,
      total: 2,
      offline: ['pad'],
      interfaceName: 'khc0',
      listenPort: 51820,
      items: [
        { name: 'phone', online: true, latestHandshake: NOW - 30 },
        { name: 'pad', online: false, latestHandshake: null },
      ],
    },
    forwards: {
      total: 1,
      tcpCount: 1,
      udpCount: 0,
      items: [
        {
          name: 'ssh',
          listenPort: 2222,
          targetHost: '10.99.0.2',
          targetPort: 22,
          protocol: 'tcp',
          active: true,
        },
      ],
    },
    certs: {
      count: 1,
      soonestDaysLeft: 20,
      expiring: [],
    },
    accessCert: { daysLeft: 45, tlsState: 'verified' },
    host: reachable
      ? { hostname: 'hub-x86', os: 'Debian 12', kernel: '6.1.0', uptime: 86400, agentVersion: '0.6.3' }
      : null,
    managedServices: reachable
      ? [
          { name: 'caddy', state: failedUnits.includes('caddy.service') ? 'failed' : 'active' },
          { name: 'khc-agent', state: failedUnits.includes('khc-agent.service') ? 'failed' : 'active' },
        ]
      : [],
    publicIp: reachable ? '198.51.100.10' : null,
    installedServices: reachable
      ? [
          {
            key: 'systemd:caddy.service',
            name: 'caddy',
            state: failedUnits.includes('caddy.service') ? 'failed' : 'running',
            target: { kind: 'systemd', unit: 'caddy.service' },
          },
          {
            key: 'systemd:khc-agent.service',
            name: 'khc-agent',
            state: failedUnits.includes('khc-agent.service') ? 'failed' : 'running',
            target: { kind: 'systemd', unit: 'khc-agent.service' },
          },
          {
            key: 'manifest:uptime-kuma:uptime-kuma',
            name: 'uptime-kuma',
            state: 'running',
            target: { kind: 'manifest', manifestId: 'uptime-kuma', instance: 'uptime-kuma' },
          },
        ]
      : [],
    failedUnits: reachable ? failedUnits : null,
  };

  const overview: NodeOverviewData = { ...defaultOverview, ...overviewPatch };
  return {
    node: {
      ...baseNode,
      expiresAt: nodeExpiresAt,
      provider: nodeProvider,
      accessMode,
      endpoint:
        accessMode === 'ip'
          ? 'http://203.0.113.20:8880'
          : accessMode === 'tunnel'
            ? 'https://tun.example.com'
            : 'https://hub.example.com',
      domain: accessMode === 'domain' ? 'hub.example.com' : null,
      status: reachable ? 'online' : 'offline',
    },
    reachable,
    route: reachable ? 'direct' : null,
    via: reachable ? 'fetch' : null,
    error: reachable ? null : 'connect timeout',
    tls: { state: accessMode === 'ip' ? 'none' : reachable ? 'verified' : 'unknown', endpoint: 'https://hub.example.com', detail: null, checkedAt: NOW },
    state: reachable
      ? {
          host: { hostname: 'hub-x86', os: 'Debian 12', kernel: '6.1.0', uptime: 86400 },
          agent: { version: overview.host?.agentVersion ?? '0.6.3', serverTime: NOW },
          ops: {
            cpu: { usagePercent: 12.4, load: [0.52] },
            mem: { total: 8_000_000_000, used: 2_000_000_000, percent: 25 },
            disks: [{ path: '/', percent: 41 }],
            services: {
              services: defaultOverview.managedServices,
              failedUnits,
            },
          },
          adapters: [],
          ports: [],
        }
      : null,
    overview,
  };
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  reachable = true;
  failedUnits = [];
  overviewStatus = 200;
  overviewPatch = {};
  accessMode = 'domain';
  nodeExpiresAt = null;
  nodeProvider = null;
  agentReleases = [];
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [baseNode] });
      if (url === '/api/v1/nodes/x86-2/overview') {
        if (overviewStatus !== 200) {
          return json({ error: { code: 'err', message: '加载失败' } }, overviewStatus);
        }
        return json(buildOverviewResponse());
      }
      if (url === '/api/v1/nodes/x86-2/snapshot') {
        return json({ ok: false, snapshot: null });
      }
      if (url === '/api/v1/agent/releases') {
        return json({ releases: agentReleases });
      }
      return json({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderOverview() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter(
    queryClient,
    createMemoryHistory({ initialEntries: ['/hubs/x86-2'] }),
  );
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return Object.assign(rendered, { router });
}

describe('节点概况页 · 单请求与核心展示（U3）', () => {
  it('只发 /overview + /snapshot，不发 /nodes/:id、/state、/apps/*、/certs', async () => {
    const { container } = await renderOverview();
    expect(await screen.findByText('1 / 1')).toBeTruthy();
    expect(screen.getByText('1 / 2')).toBeTruthy();
    expect(screen.getByText('端口转发', { selector: '.ui-workload-label' }).nextElementSibling?.textContent).toBe('1');
    expect(screen.getByText('1 张 · 20 天')).toBeTruthy();
    expect(container.querySelector('.ui-kpi-strip')).toBeNull();
    expect(screen.getByTitle('证书库（不含自动签发）')).toBeTruthy();
    expect(screen.getByText(/HTTPS · 接入证书剩 45 天/)).toBeTruthy();
    expect(screen.getByText('v0.6.3')).toBeTruthy();
    const appsCard = screen.getByText('工作负载').closest('.ui-card') as HTMLElement;
    const blogRow = within(appsCard).getByText('blog').closest('.ui-overview-row') as HTMLElement;
    expect(within(blogRow).getByText('正常')).toBeTruthy();
    // 发布地址直接可打开、可复制
    const link = within(blogRow).getByRole('link', { name: /blog\.example\.dev:8443/ });
    expect(link.getAttribute('href')).toBe('https://blog.example.dev:8443');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(within(blogRow).getByRole('button', { name: '复制 blog 的地址' })).toBeTruthy();
    expect(within(within(appsCard).getByText('caddy').closest('button')!).getByText('运行中')).toBeTruthy();
    expect(within(within(appsCard).getByText('khc-agent').closest('button')!).getByText('运行中')).toBeTruthy();
    expect(within(within(appsCard).getByText('uptime-kuma').closest('button')!).getByText('运行中')).toBeTruthy();
    expect(within(appsCard).getByText('Peer', { selector: '.ui-overview-subhead span' })).toBeTruthy();
    expect(within(within(appsCard).getByText('phone').closest('button')!).getByText('在线')).toBeTruthy();
    expect(within(within(appsCard).getByText('pad').closest('button')!).getByText('离线')).toBeTruthy();
    // 应用行不堆叠上游地址；端口转发给出公网 IP:端口，只提供复制
    expect(screen.queryByText('10.99.0.2:8080')).toBeNull();
    const sshRow = within(appsCard).getByText('ssh').closest('.ui-overview-row') as HTMLElement;
    expect(within(sshRow).getByText('198.51.100.10:2222')).toBeTruthy();
    expect(within(sshRow).getByRole('button', { name: '复制 ssh 的地址' })).toBeTruthy();
    expect(within(sshRow).queryByRole('link')).toBeNull();
    expect(sshRow.textContent).toMatch(/TCP → 10\.99\.0\.2:22/);
    // 右侧主机卡展示 IP 地址（带复制按钮）与到期时间，并移除旧受管服务块
    const hostCardEl = screen
      .getAllByText('主机状态')
      .find((el) => el.classList.contains('ui-card-title'))!
      .closest('.ui-card') as HTMLElement;
    // 身份头取消后，接入地址、接入证书与 Agent 版本归入主机卡
    expect(within(hostCardEl).getByText('接入地址')).toBeTruthy();
    expect(within(hostCardEl).getByRole('button', { name: '复制接入地址' })).toBeTruthy();
    expect(within(hostCardEl).getByText('接入证书')).toBeTruthy();
    expect(within(hostCardEl).getByText('v0.6.3')).toBeTruthy();
    expect(within(hostCardEl).getByText('公网 IPv4')).toBeTruthy();
    expect(within(hostCardEl).getByText('198.51.100.10')).toBeTruthy();
    expect(within(hostCardEl).getByRole('button', { name: '复制' })).toBeTruthy();
    expect(within(hostCardEl).getByText('云厂商')).toBeTruthy();
    expect(within(hostCardEl).getByText('到期时间')).toBeTruthy();
    expect(within(hostCardEl).getAllByText('未设置')).toHaveLength(2);
    expect(within(hostCardEl).queryByText('受管服务')).toBeNull();
    expect(screen.getByText('12.4%')).toBeTruthy();
    expect(screen.getByText('25%')).toBeTruthy();
    expect(screen.getByText('41%')).toBeTruthy();
    // 在线状态仅保留在节点栏，页头/正文不重复
    expect(screen.queryByText('组网节点')).toBeNull();

    await waitFor(() => {
      expect(requests).toContain('/api/v1/nodes/x86-2/overview');
    });
    expect(requests).not.toContain('/api/v1/nodes/x86-2');
    expect(requests).not.toContain('/api/v1/nodes/x86-2/state');
    expect(requests.some((u) => u.includes('/apps'))).toBe(false);
    expect(requests).not.toContain('/api/v1/certs');
    expect(container.textContent).not.toContain('对外服务');
  });

  it('HTTP 502 应用异常进「需要处理」并在应用行标红状态码', async () => {
    overviewPatch = {
      apps: {
        online: 0,
        total: 1,
        issues: [{ name: 'hermes', domain: 'h.example.com', state: 'warn', status: 502 }],
        staticCount: 0,
        redirectCount: 0,
        items: [
          {
            name: 'hermes',
            domain: 'h.example.com',
            upstream: '127.0.0.1:8000',
            verdict: 'issue',
            status: 502,
            error: 'HTTP 502',
          },
        ],
      },
    };
    const { container } = await renderOverview();
    await screen.findByText('1 个离线');
    const triage = container.querySelector('.ui-triage-strip');
    expect(triage).toBeTruthy();
    expect(triage!.textContent).toContain('应用异常');
    expect(triage!.textContent).toContain('hermes');
    expect(triage!.textContent).toContain('HTTP 502');
  });

  it('未安装 WireGuard 的节点不渲染 Peer 统计与明细，页面零 Peer/WireGuard 文案', async () => {
    overviewPatch = {
      peers: {
        enabled: false,
        online: null,
        total: 0,
        offline: [],
        interfaceName: null,
        listenPort: null,
        items: [],
      },
      forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
      certs: { count: 0, soonestDaysLeft: null, expiring: [] },
    };
    const { container } = await renderOverview();
    await screen.findByText('blog');
    const main = container.querySelector('.ui-hub-content')?.textContent ?? '';
    expect(main).not.toMatch(/peer/i);
    expect(main).not.toMatch(/wireguard/i);
    expect(screen.queryByText('隧道节点')).toBeNull();
    expect(screen.queryByText('暂无')).toBeNull();
    expect(screen.queryByText('0 / 0')).toBeNull();
  });

  it('节点离线：D1 配置与总计数仍展示，不显示主机假 0% 也不报「0 / N」', async () => {
    reachable = false;
    overviewPatch = {
      apps: {
        online: null,
        total: 2,
        issues: [],
        staticCount: 0,
        redirectCount: 0,
        items: [
          { name: 'a', domain: 'a.dev', upstream: '127.0.0.1:80', verdict: 'unknown', status: null, error: null },
          { name: 'b', domain: 'b.dev', upstream: '127.0.0.1:81', verdict: 'unknown', status: null, error: null },
        ],
      },
      peers: {
        enabled: true,
        online: null,
        total: 2,
        offline: [],
        interfaceName: 'khc0',
        listenPort: 51820,
        items: [
          { name: 'phone', online: null, latestHandshake: null },
          { name: 'pad', online: null, latestHandshake: null },
        ],
      },
    };
    const { container } = await renderOverview();
    // S-05：离线只出 1 条横幅，标题带数据时间，原始错误折进「详情」
    expect(await screen.findByText(/^节点离线 · 数据截至/)).toBeTruthy();
    const dangerBanners = container.querySelectorAll('.ui-banner-danger');
    expect(dangerBanners).toHaveLength(1);
    expect(dangerBanners[0]!.querySelector('details summary')?.textContent).toBe('详情');
    expect(dangerBanners[0]!.textContent).toContain('connect timeout');
    expect(screen.queryByText('节点不可达')).toBeNull();
    // render #5：离线指标只给总数并标注缓存；栅格固定 4 列
    expect(screen.queryByText('应用在线')).toBeNull();
    expect(container.textContent).toMatch(/缓存 · /);
    expect(container.querySelector('.ui-workload-cached')?.textContent).toContain('缓存');
    expect(screen.getByText('节点离线，暂无实时主机指标')).toBeTruthy();
    expect(screen.queryByText('0 / 2')).toBeNull();
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('a')).toBeTruthy();
  });

  it('系统自带单元失败：不进「需要处理」，只在主机卡片保留一行入口（PR #96/#97 回归）', async () => {
    failedUnits = ['unattended-upgrades.service', 'fwupd.service'];
    const { container } = await renderOverview();
    await screen.findByText('2 个系统单元失败');
    const triage = container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(triage).not.toContain('unattended-upgrades');
    expect(triage).not.toContain('fwupd');
  });

  it('面板受管单元失败：进「需要处理」且在服务与应用列表显示失败状态', async () => {
    failedUnits = ['khc-agent.service', 'caddy.service'];
    const { container } = await renderOverview();
    expect((await screen.findAllByText('服务失败')).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('失败').length).toBeGreaterThanOrEqual(2);
    const triage = container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(triage).toContain('khc-agent.service');
    expect(triage).toContain('caddy.service');
    expect(triage).toContain('服务失败');
  });

  it('接口报错：渲染错误横幅与重试按钮', async () => {
    overviewStatus = 500;
    await renderOverview();
    expect(await screen.findByText('无法加载概况')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('U4 节点到期（30 天阈值）：主机卡片展示到期日与临期高亮，标题栏不再重复徽标', async () => {
    nodeExpiresAt = '2026-12-31';
    overviewPatch = { expiresAt: '2026-12-31', expiresDaysLeft: 40 };
    const neutralRender = await renderOverview();
    expect(await screen.findByText('2026-12-31')).toBeTruthy();
    expect(neutralRender.container.querySelector('.ui-expiry-chip')).toBeNull();
    expect(neutralRender.container.querySelector('.ui-triage-strip')?.textContent ?? '').not.toContain(
      '即将到期',
    );
    cleanup();

    nodeExpiresAt = '2026-12-10';
    overviewPatch = { expiresAt: '2026-12-10', expiresDaysLeft: 20 };
    const warnRender = await renderOverview();
    expect(await screen.findByText('2026-12-10 · 剩 20 天')).toBeTruthy();
    expect(warnRender.container.querySelector('.ui-expiry-chip')).toBeNull();
    expect(warnRender.container.querySelector('.ui-host-expiry.is-warn')?.textContent).toBe(
      '2026-12-10 · 剩 20 天',
    );
    const warnTriage = warnRender.container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(warnTriage).toContain('即将到期');
    expect(warnTriage).toContain('节点到期剩 20 天');
    cleanup();

    nodeExpiresAt = '2026-11-21';
    overviewPatch = { expiresAt: '2026-11-21', expiresDaysLeft: 0 };
    const dueRender = await renderOverview();
    expect(await screen.findByText('2026-11-21 · 今日到期')).toBeTruthy();
    expect(dueRender.container.querySelector('.ui-expiry-chip')).toBeNull();
    expect(dueRender.container.querySelector('.ui-host-expiry.is-danger')?.textContent).toBe(
      '2026-11-21 · 今日到期',
    );
    const dueTriage = dueRender.container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(dueTriage).toContain('节点已过期');
    expect(dueTriage).toContain('节点今日到期');
  });

  it('publicIp 为空与无已发布应用/服务时展示空态占位；点击各行跳转到对应详情抽屉', async () => {
    overviewPatch = {
      publicIp: null,
      apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
      installedServices: [],
    };
    await renderOverview();
    expect(await screen.findByText('未探测')).toBeTruthy();
    expect(screen.getByText('暂无已发布应用')).toBeTruthy();
    expect(screen.getByText('尚未安装服务')).toBeTruthy();
    cleanup();

    overviewPatch = {};
    const appClick = await renderOverview();
    await userEvent.click(await screen.findByText('blog'));
    await waitFor(() => {
      expect(appClick.router.state.location.pathname).toBe('/hubs/x86-2/sites');
      expect((appClick.router.state.location.search as Record<string, unknown>).drawer).toBe(
        'site:blog',
      );
    });
    cleanup();

    const systemdClick = await renderOverview();
    await userEvent.click(await screen.findByText('caddy'));
    await waitFor(() => {
      expect(systemdClick.router.state.location.pathname).toBe('/hubs/x86-2/ops');
      expect((systemdClick.router.state.location.search as Record<string, unknown>).unit).toBe(
        'caddy.service',
      );
    });
    cleanup();

    const manifestClick = await renderOverview();
    await userEvent.click(await screen.findByText('uptime-kuma'));
    await waitFor(() => {
      expect(manifestClick.router.state.location.pathname).toBe('/hubs/x86-2/sites');
      expect((manifestClick.router.state.location.search as Record<string, unknown>).installed).toBe(
        'uptime-kuma::uptime-kuma',
      );
    });
    cleanup();

    const peerClick = await renderOverview();
    await userEvent.click(await screen.findByText('phone'));
    await waitFor(() => {
      expect(peerClick.router.state.location.pathname).toBe('/hubs/x86-2/wireguard');
      expect((peerClick.router.state.location.search as Record<string, unknown>).drawer).toBe(
        'peer:phone',
      );
    });
  });

  it('Agent 落后发布清单时在「需要处理」提示可升级并直达节点设置，已是最新版时不提示', async () => {
    agentReleases = [
      {
        version: '0.6.5',
        url: 'https://example.com/khc-agent-0.6.5.tar.gz',
        sha256: 'a'.repeat(64),
      },
    ];
    overviewPatch = {
      host: {
        hostname: 'hub-x86',
        os: 'Debian 12',
        kernel: '6.1.0',
        uptime: 86400,
        agentVersion: '0.6.0',
      },
    };
    const outdated = await renderOverview();
    expect(await screen.findByText('可升级')).toBeTruthy();
    expect(screen.getByText('Agent v0.6.5')).toBeTruthy();
    expect(screen.getByText('当前 v0.6.0 · 最新 v0.6.5')).toBeTruthy();
    await userEvent.click(screen.getByText('Agent v0.6.5'));
    await waitFor(() => {
      expect(outdated.router.state.location.pathname).toBe('/hubs/x86-2/settings');
    });
    cleanup();

    overviewPatch = {
      host: {
        hostname: 'hub-x86',
        os: 'Debian 12',
        kernel: '6.1.0',
        uptime: 86400,
        agentVersion: '0.6.5',
      },
    };
    const current = await renderOverview();
    expect(await screen.findByText('v0.6.5')).toBeTruthy();
    expect(current.container.querySelector('.ui-triage-strip')?.textContent ?? '').not.toContain(
      '可升级',
    );
  });

  it('主机卡片常驻展示云厂商与双栈公网 IPv6 地址（未填时显示未设置）', async () => {
    nodeProvider = '阿里云';
    overviewPatch = { publicIpv6: '2408:4005::1' };
    await renderOverview();
    expect(await screen.findByText('云厂商')).toBeTruthy();
    expect(screen.getByText('阿里云')).toBeTruthy();
    expect(screen.getByText('公网 IPv6')).toBeTruthy();
    expect(screen.getByText('2408:4005::1')).toBeTruthy();

    cleanup();
    nodeProvider = null;
    overviewPatch = {};
    await renderOverview();
    expect(await screen.findByText('云厂商')).toBeTruthy();
    expect(screen.getAllByText('未设置').length).toBeGreaterThanOrEqual(2);
  });
});
