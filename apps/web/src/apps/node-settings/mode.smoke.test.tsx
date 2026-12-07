// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp, jsonResponse as json } from '../../test/renderApp';

const NOW = Math.floor(Date.now() / 1000);

const node = {
  id: 'tyo-1',
  name: 'tyo-1',
  endpoint: 'https://203.0.113.10:8880',
  tunnelEndpoint: null,
  liveEndpoint: null,
  preferredRoute: 'direct',
  status: 'online',
  lastSeenAt: NOW,
  createdAt: 1,
  updatedAt: 2,
};

const wgConfig = {
  enabled: true,
  interface: {
    name: 'wg0',
    address: '10.99.0.1/24',
    listenPort: 51820,
    privateKey: '',
    publicKey: 'PUB',
    mtu: 1420,
    extIface: 'eth0',
    publicEndpoint: '',
    postUp: '',
    postDown: '',
  },
  peers: [
    {
      name: 'phone',
      publicKey: 'PEER',
      privateKey: '',
      allowedIps: ['10.99.0.2/32'],
      keepalive: 25,
      endpoint: null,
      enabled: true,
    },
  ],
};

let mode: 'wg' | 'caddy' | 'unknown' = 'wg';
let modeReachableOverride: boolean | null = null;
let blockers: { code: string; message: string; fixRoute?: string }[] = [];
let warnings: { code: string; message: string }[] = [];
let wireguardRunning = true;
let applyFails = false;
let includeOverviewMode = false;
let requests: { url: string; init?: RequestInit }[] = [];

function modeBody() {
  return {
    nodeId: 'tyo-1',
    mode,
    target: mode === 'wg' ? 'caddy' : mode === 'caddy' ? 'wg' : null,
    reachable: modeReachableOverride ?? mode !== 'unknown',
    blockers,
    warnings,
    checkedAt: NOW,
  };
}

function appConfig() {
  return {
    app: 'wireguard',
    schemaVersion: 1,
    config: { ...wgConfig, enabled: mode === 'wg' },
    rev: 2,
    appliedRev: 2,
    updatedAt: NOW,
  };
}

function mockApi() {
  mode = 'wg';
  modeReachableOverride = null;
  blockers = [];
  warnings = [];
  wireguardRunning = true;
  applyFails = false;
  includeOverviewMode = false;
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [node] });
      if (url === '/api/v1/nodes/tyo-1') {
        return json({
          node: {
            ...node,
            summary: {
              mode: mode === 'wg' ? 'wg' : 'caddy',
              peers: mode === 'wg' ? 1 : null,
              sites: null,
              forwards: null,
            },
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/overview') {
        return json({
          node: {
            ...node,
            summary: {
              mode: mode === 'wg' ? 'wg' : 'caddy',
              peers: mode === 'wg' ? 1 : null,
              sites: null,
              forwards: null,
            },
          },
          reachable: true,
          route: 'direct',
          via: 'tcp',
          error: null,
          tls: { state: 'none', endpoint: 'http://203.0.113.10:8880', detail: null, checkedAt: NOW },
          state: {
            host: { hostname: 'hub-tyo' },
            adapters: [{ name: 'wireguard', version: '1.0.0', status: { running: wireguardRunning } }],
            ports: [],
          },
          overview: {
            apps: { online: null, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
            peers: {
              enabled: mode === 'wg',
              online: mode === 'wg' ? 1 : null,
              total: mode === 'wg' ? 1 : 0,
              offline: [],
              interfaceName: 'wg0',
              listenPort: 51820,
              items: mode === 'wg' ? [{ name: 'phone', online: true, latestHandshake: NOW }] : [],
            },
            forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: null, tlsState: 'none' },
            host: { hostname: 'hub-tyo', os: null, kernel: null, uptime: null, agentVersion: null },
            managedServices: [],
            failedUnits: [],
          },
          ...(includeOverviewMode ? { mode: modeBody() } : {}),
        });
      }
      if (url === '/api/v1/nodes/tyo-1/mode') return json(modeBody());
      if (url === '/api/v1/nodes/tyo-1/state') {
        return json({
          reachable: true,
          route: 'direct',
          via: 'tcp',
          error: null,
          state: {
            host: { hostname: 'hub-tyo' },
            adapters: [{ name: 'wireguard', version: '1.0.0', status: { running: wireguardRunning } }],
            ports: [],
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({
          apps: [appConfig()],
          adapters: [{ name: 'wireguard', version: '1.0.0', api: 1 }],
          adaptersError: null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard') {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { config?: Record<string, unknown> };
          const enabled = body.config?.enabled !== false;
          mode = enabled ? 'wg' : 'caddy';
          wireguardRunning = enabled;
          blockers = [];
          return json({ app: appConfig() });
        }
        return json({ app: appConfig() });
      }
      if (url.endsWith('/apps/wireguard/plan') || url.endsWith('/apps/wireguard/apply')) {
        if (applyFails) {
          return json({ ok: false, error: { code: 'MODE_APPLY_FAILED', message: '应用失败' } });
        }
        return json({ ok: true, rev: 3, appliedRev: 3 });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/port-forward') {
        return json({
          app: {
            app: 'port-forward',
            schemaVersion: 1,
            config: { forwards: [] },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url === '/api/v1/diagnostics/hints') return json({ hintsVersion: '2026-10-26.1', hints: [] });
      if (url.startsWith('/api/v1/nodes/tyo-1/diagnostics')) {
        return json({
          nodeId: 'tyo-1',
          generatedAt: NOW,
          durationMs: 10,
          hintsVersion: '2026-10-26.1',
          reachable: true,
          route: 'direct',
          via: 'tcp',
          checks: [],
        });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  mockApi();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderRoute(path: string) {
  renderApp(path);
}

async function openModeSegment() {
  await screen.findByText('节点模式');
}

async function openSwitchDrawer() {
  await openModeSegment();
  await userEvent.click(await screen.findByRole('button', { name: '切换到 Caddy 网关' }));
  expect(await screen.findByText('当前为组网节点')).toBeTruthy();
}

describe('节点模式 UI', () => {
  it('设置页展示 3 态徽章；blocker 禁用切换并提供修复入口', async () => {
    blockers = [
      {
        code: 'MODE_BLOCKED_CADDY_NOT_RUNNING',
        message: 'Caddy 未运行，切到网关前请先修复。',
        fixRoute: '/hubs/:hubId/sites',
      },
    ];
    await renderRoute('/hubs/tyo-1/settings');
    await openModeSegment();
    expect((await screen.findAllByText('节点模式')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('组网节点')).length).toBeGreaterThan(0);
    await openSwitchDrawer();
    expect(await screen.findByText('Caddy 未运行，切到网关前请先修复。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '去处理' })).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '确认切换 · Caddy 网关' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it('勾选影响摘要后一次确认即可切换成功', async () => {
    warnings = [
      {
        code: 'MODE_WARN_IMPACT',
        message: '切换后：2 个客户端会断开（其中 1 个在线）；1 条端口转发会停止。',
      },
    ];
    await renderRoute('/hubs/tyo-1/settings');
    await openSwitchDrawer();

    expect(await screen.findByText('影响摘要')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '确认切换 · Caddy 网关' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox', { name: '我已了解以上影响' }));
    expect(
      (screen.getByRole('button', { name: '确认切换 · Caddy 网关' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: '确认切换 · Caddy 网关' }));

    expect(await screen.findByText('已切换到Caddy 网关')).toBeTruthy();
    expect(await screen.findByText(/已停用 WireGuard 网卡并释放 UDP 端口/)).toBeTruthy();
    expect(await screen.findByText('需要彻底清理 WireGuard 配置与密钥？')).toBeTruthy();
    const put = requests.find(
      (item) => item.url === '/api/v1/nodes/tyo-1/apps/wireguard' && item.init?.method === 'PUT',
    );
    expect(put).toBeTruthy();
    const putBody = JSON.parse(String(put?.init?.body)) as { config: { enabled: boolean } };
    expect(putBody.config.enabled).toBe(false);
    expect(requests.some((item) => item.url.endsWith('/apps/wireguard/plan'))).toBe(true);
    expect(requests.some((item) => item.url.endsWith('/apps/wireguard/apply'))).toBe(true);
    expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/state')).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: '前往组件清理' }));
    expect(await screen.findByText('内置组件')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Agent 与接入' }));
    expect((await screen.findAllByText('Caddy 网关')).length).toBeGreaterThan(0);
  });

  it('切换失败在同一屏显示错误码、重试与诊断', async () => {
    applyFails = true;
    await renderRoute('/hubs/tyo-1/settings');
    await openSwitchDrawer();
    await userEvent.click(screen.getByRole('button', { name: '确认切换 · Caddy 网关' }));

    expect(await screen.findByText('切换失败')).toBeTruthy();
    expect(await screen.findByText('错误码 MODE_APPLY_FAILED')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看诊断' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认切换 · Caddy 网关' })).toBeTruthy();
    // 保存成功、应用失败：说明「已保存未生效」的半状态与恢复办法（#11）
    expect(screen.getByText(/配置已保存但未生效/)).toBeTruthy();
    expect(screen.queryByText('可以重试；失败时保留原配置，不会删除密钥或证书。')).toBeNull();
  });

  it('多条影响警告全部列出，一个勾选覆盖整体（#11）', async () => {
    warnings = [
      { code: 'MODE_WARN_IMPACT', message: '切换后：2 个客户端会断开（其中 1 个在线）。' },
      { code: 'MODE_WARN_FORWARD', message: '1 条端口转发会停止。' },
    ];
    await renderRoute('/hubs/tyo-1/settings');
    await openSwitchDrawer();
    expect(await screen.findByText('切换后：2 个客户端会断开（其中 1 个在线）。')).toBeTruthy();
    expect(screen.getByText('1 条端口转发会停止。')).toBeTruthy();
    expect(screen.getAllByRole('checkbox', { name: '我已了解以上影响' })).toHaveLength(1);
  });

  it('unknown 模式展示提示并隐藏无效切换按钮', async () => {
    mode = 'unknown';
    wireguardRunning = false;
    await renderRoute('/hubs/tyo-1/settings');
    await openModeSegment();
    const badges = await screen.findAllByText('未确认');
    expect(badges.length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: '节点模式说明' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Agent 不可达或还没有网络配置，暂时无法切换模式。',
    );
    expect(screen.queryByRole('button', { name: '切换到 Caddy 网关' })).toBeNull();
  });

  it('caddy 模式下 WireGuard 页只读并提示', async () => {
    mode = 'caddy';
    wireguardRunning = false;
    await renderRoute('/hubs/tyo-1/wireguard');
    expect(await screen.findByText('当前是 Caddy 网关模式，WireGuard 已停用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加客户端' })).toBeNull();
    expect(screen.queryByRole('button', { name: '立即生效' })).toBeNull();
  });

  it('caddy 模式下端口转发卡保持可用且不再被模式锁死', async () => {
    mode = 'caddy';
    wireguardRunning = false;
    await renderRoute('/hubs/tyo-1/wireguard');
    expect(await screen.findByText('端口转发')).toBeTruthy();
    expect(screen.queryByText('端口转发依赖 WireGuard，当前不可用')).toBeNull();
  });

  it('390 宽度下模式卡与抽屉仍可操作', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      await renderRoute('/hubs/tyo-1/settings');
      expect(await screen.findByText('节点模式')).toBeTruthy();
      await openSwitchDrawer();
      expect(screen.getByRole('button', { name: '确认切换 · Caddy 网关' })).toBeTruthy();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('概况页走 /overview 单请求聚合，不再请求 /mode 与 /state', async () => {
    mode = 'caddy';
    wireguardRunning = false;
    await renderRoute('/hubs/tyo-1');
    expect(await screen.findByRole('heading', { name: 'tyo-1' })).toBeTruthy();
    expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/overview')).toBe(true);
    expect(requests.some((item) => item.url.endsWith('/mode'))).toBe(false);
    expect(requests.some((item) => item.url.endsWith('/state'))).toBe(false);
  });

  it('unknown 且节点在线时展示「未配置组网」而不是「未确认」', async () => {
    mode = 'unknown';
    modeReachableOverride = true;
    wireguardRunning = false;
    await renderRoute('/hubs/tyo-1/settings');
    await openModeSegment();
    expect((await screen.findAllByText('未配置组网')).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: '节点模式说明' }));
    expect((await screen.findByRole('tooltip')).textContent).toMatch(/当前尚未配置 WireGuard 组网/);
  });

  it('设置页 /overview 已返回 mode 时直接回填缓存，不再额外请求 /mode', async () => {
    includeOverviewMode = true;
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('节点模式')).toBeTruthy();
    expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/overview')).toBe(true);
    expect(requests.some((item) => item.url.endsWith('/mode'))).toBe(false);
  });
});
