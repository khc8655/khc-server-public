// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../../app/router';
import { isOrphanPeerTarget } from './ForwardsCard';

const NOW = Math.floor(Date.now() / 1000);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const node = {
  id: 'tyo-1',
  name: 'tyo-1',
  endpoint: 'https://203.0.113.10:8880',
  tunnelEndpoint: null,
  liveEndpoint: 'https://hub.example.com',
  preferredRoute: 'direct',
  status: 'online',
  lastSeenAt: NOW,
  createdAt: 1,
  updatedAt: 2,
};

function state(empty = false) {
  return {
    reachable: true,
    route: 'direct',
    via: 'fetch',
    error: null,
    state: {
      host: { hostname: 'hub' },
      adapters: [
        {
          name: 'wireguard',
          version: '1.0.0',
          appliedRev: 1,
          status: { installed: true, running: true, interface: 'wg0', peers: [], rotations: [] },
        },
        {
          name: 'port-forward',
          version: '1.0.0',
          status: {
            installed: pfInstalled,
            socatAvailable: socatOk,
            running: true,
            socatVersion: '1.8.0.0',
            forwards: empty
              ? []
              : [
                  { name: 'ssh', protocol: 'tcp', listenPort: 7001, active: true, enabled: true },
                  {
                    name: 'dns',
                    protocol: 'udp',
                    listenPort: 5300,
                    active: false,
                    enabled: true,
                    error: 'unit failed',
                  },
                ],
          },
        },
      ],
      ports: [],
    },
  };
}

function app(empty = false, applied = true) {
  const forwards = empty
    ? []
    : [
        {
          name: 'ssh',
          protocol: 'tcp',
          listenPort: 7001,
          targetHost: '10.99.0.2',
          targetPort: 22,
          enabled: true,
          note: '手机 SSH',
        },
        {
          name: 'dns',
          protocol: 'udp',
          listenPort: 5300,
          targetHost: '10.99.0.2',
          targetPort: 53,
          enabled: true,
          note: '',
        },
        {
          name: 'legacy',
          protocol: 'tcp',
          listenPort: 9000,
          targetHost: '10.99.0.9',
          targetPort: 9000,
          enabled: false,
          note: 'old',
        },
        {
          name: 'pending',
          protocol: 'tcp',
          listenPort: 9100,
          targetHost: '10.99.0.10',
          targetPort: 9100,
          enabled: true,
          note: 'new',
        },
      ];
  return {
    app: 'port-forward',
    schemaVersion: 1,
    config: { forwards },
    rev: applied ? 1 : 2,
    appliedRev: 1,
    updatedAt: NOW,
  };
}

const wireguardApp = {
  app: 'wireguard',
  schemaVersion: 1,
  config: {
    interface: {
      name: 'wg0',
      address: '10.99.0.1/24',
      listenPort: 51820,
      privateKey: '',
      publicKey: 'SERVERPUBLICKEY',
      mtu: 1420,
      extIface: 'eth0',
      publicEndpoint: 'vpn.example.dev:51820',
      postUp: '',
      postDown: '',
    },
    peers: [
      {
        name: 'pixel-8',
        publicKey: 'A'.repeat(43) + '=',
        privateKey: 'PRIV',
        allowedIps: ['10.99.0.2/32'],
        keepalive: 25,
        endpoint: null,
        enabled: true,
      },
    ],
  },
  rev: 1,
  appliedRev: 1,
  updatedAt: NOW,
};

let nodeMode: 'wg' | 'caddy' = 'wg';
let emptyMode = false;
let applyFails = false;
let holdNextPut = false;
let releaseHeldPut: (() => void) | null = null;
/** 端口转发组件实装状态：有转发配置时为真。 */
let pfInstalled = true;
/** socat 是否在节点上；false 时给出「安装 socat」入口。 */
let socatOk = true;
let wgPeersOverride: typeof wireguardApp.config.peers | null = null;
let caddySitesOverride: { name: string; domain: string; listenPort: number; enabled: boolean }[] | null = null;
let nodeOpenPortsOverride: { port: string; proto: 'tcp' | 'udp' | 'both'; note: string }[] = [];
let currentApp = app();
let requests: { url: string; init?: RequestInit }[] = [];

function mockApi() {
  nodeMode = 'wg';
  emptyMode = false;
  applyFails = false;
  holdNextPut = false;
  releaseHeldPut = null;
  pfInstalled = true;
  socatOk = true;
  wgPeersOverride = null;
  caddySitesOverride = null;
  nodeOpenPortsOverride = [];
  currentApp = app();
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [{ ...node, openPorts: nodeOpenPortsOverride }] });
      if (url === '/api/v1/nodes/tyo-1') return json({ node: { ...node, openPorts: nodeOpenPortsOverride } });
      if (url === '/api/v1/nodes/tyo-1/mode') {
        return json({
          nodeId: 'tyo-1',
          mode: nodeMode,
          target: nodeMode === 'wg' ? 'caddy' : 'wg',
          reachable: true,
          blockers: [],
          warnings: [],
          checkedAt: NOW,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/overview') {
        return json({
          node: { ...node, openPorts: nodeOpenPortsOverride },
          ...state(emptyMode),
          overview: {
            apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
            peers: { enabled: false, online: 0, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
            forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: null, tlsState: 'none' },
            host: null,
            managedServices: [],
            failedUnits: null,
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        const wg = wgPeersOverride
          ? { ...wireguardApp, config: { ...wireguardApp.config, peers: wgPeersOverride } }
          : wireguardApp;
        return json({
          apps: [
            wg,
            currentApp,
            ...(caddySitesOverride
              ? [{ app: 'caddy-site', schemaVersion: 1, config: { sites: caddySitesOverride }, rev: 1, appliedRev: 1, updatedAt: NOW }]
              : []),
          ],
          adapters: [
            { name: 'wireguard', version: '1.0.0', api: 1 },
            { name: 'port-forward', version: '1.0.0', api: 1 },
            ...(caddySitesOverride ? [{ name: 'caddy-site', version: '1.0.0', api: 1 }] : []),
          ],
          adaptersError: null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/caddy-site') {
        return json({
          app: {
            app: 'caddy-site',
            schemaVersion: 1,
            config: { sites: caddySitesOverride ?? [] },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard') {
        const wg = wgPeersOverride
          ? { ...wireguardApp, config: { ...wireguardApp.config, peers: wgPeersOverride } }
          : wireguardApp;
        return json({ app: wg });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/port-forward') {
        if (init?.method === 'PUT') {
          const finishPut = () => {
            const body = JSON.parse(String(init.body)) as { config?: Record<string, unknown> };
            currentApp = {
              ...currentApp,
              config: (body.config ?? currentApp.config) as unknown as typeof currentApp.config,
              rev: currentApp.rev + 1,
              updatedAt: NOW,
            };
            return json({ app: currentApp });
          };
          if (holdNextPut) {
            holdNextPut = false;
            return new Promise<Response>((resolve) => {
              releaseHeldPut = () => resolve(finishPut());
            });
          }
          return finishPut();
        }
        return json({ app: currentApp });
      }
      if (url.endsWith('/apps/port-forward/apply')) {
        if (applyFails) {
          return json({
            ok: false,
            error: {
              code: 'validation_failed',
              message: '监听端口冲突',
              details: { listenPort: 7001 },
            },
          });
        }
        return json({ ok: true, rev: currentApp.rev, appliedRev: currentApp.rev });
      }
      if (url.endsWith('/apps/port-forward/install')) {
        return json({ ok: true, taskId: 'tsk-socat' });
      }
      if (url.endsWith('/tasks/tsk-socat')) {
        const pollCount = requests.filter((r) => r.url.endsWith('/tasks/tsk-socat')).length;
        if (pollCount >= 2) {
          socatOk = true;
          return json({
            task: { id: 'tsk-socat', state: 'done', progress: 100, logs: ['installed socat'], result: null, error: null },
          });
        }
        return json({
          task: { id: 'tsk-socat', state: 'running', progress: 40, logs: ['installing socat'], result: null, error: null },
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

async function renderWireGuard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/hubs/tyo-1/wireguard'] }));
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('网络页 · 端口转发卡', () => {
  it('卡内展示转发列表与四种状态', async () => {
    await renderWireGuard();
    expect(await screen.findByRole('heading', { name: '网络' })).toBeTruthy();
    expect(await screen.findByText('端口转发')).toBeTruthy();
    expect((await screen.findAllByText('ssh')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('10.99.0.2:22')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('生效')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('失败')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('停用')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('待生效')).length).toBeGreaterThan(0);
  });

  it('缺 socat：中性说明 + 安装入口，不是告警横幅', async () => {
    socatOk = false;
    await renderWireGuard();
    const title = await screen.findByText('节点上还没有 socat');
    const banner = title.closest('.ui-banner');
    expect(banner?.className).toContain('ui-banner-neutral');
    expect(banner?.className).not.toContain('ui-banner-warn');
    expect(screen.getByRole('button', { name: '安装 socat' })).toBeTruthy();
  });

  it('socat 已装但没有转发规则：不误报「服务未就绪」', async () => {
    pfInstalled = false;
    emptyMode = true;
    currentApp = app(true);
    await renderWireGuard();
    expect(await screen.findByText('还没有转发规则')).toBeTruthy();
    expect(screen.queryByText('节点上还没有 socat')).toBeNull();
    expect(screen.queryByRole('button', { name: '安装 socat' })).toBeNull();
  });

  it('空状态显示添加入口', async () => {
    emptyMode = true;
    currentApp = app(true);
    await renderWireGuard();
    expect(await screen.findByText('还没有转发规则')).toBeTruthy();
    expect((await screen.findAllByRole('button', { name: '添加转发' })).length).toBeGreaterThan(0);
  });

  it('添加转发并保存生效：PUT 后直接 apply（不再冗余前置 plan，#233 O9）', async () => {
    await renderWireGuard();
    await userEvent.click((await screen.findAllByRole('button', { name: '添加转发' }))[0] as HTMLElement);

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');
    fireEvent.change(within(drawer).getByLabelText('名称'), { target: { value: 'web' } });
    fireEvent.change(within(drawer).getByLabelText('对外端口'), { target: { value: '8080' } });
    fireEvent.change(within(drawer).getByLabelText('目标主机'), { target: { value: '10.99.0.3' } });
    fireEvent.change(within(drawer).getByLabelText('目标端口'), { target: { value: '80' } });
    await userEvent.click(within(drawer).getByRole('button', { name: '保存并生效' }));

    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((dialog) => dialog.textContent?.includes('下发转发配置？'));
    if (!confirm) throw new Error('missing apply confirm');
    await userEvent.click(within(confirm).getByRole('button', { name: '保存并生效' }));

    await waitFor(() => {
      expect(requests.some((item) => item.url.endsWith('/apply'))).toBe(true);
    });
    expect(requests.some((item) => item.url.endsWith('/plan'))).toBe(false);
    const put = requests.find(
      (item) => item.url === '/api/v1/nodes/tyo-1/apps/port-forward' && item.init?.method === 'PUT',
    );
    expect(put).toBeTruthy();
    const body = JSON.parse(String(put?.init?.body)) as {
      config: { forwards: { name: string; listenPort: number; targetHost: string }[] };
    };
    expect(body.config.forwards.some((item) => item.name === 'web')).toBe(true);
    expect(body.config.forwards.find((item) => item.name === 'web')?.listenPort).toBe(8080);
  });

  it('目标主机可直接输入与下拉选本机或 Peer，无需先切自定义模式', async () => {
    await renderWireGuard();
    await userEvent.click((await screen.findAllByText('ssh'))[0] as HTMLElement);

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');
    const target = within(drawer).getByLabelText(/^目标主机/) as HTMLInputElement;
    expect(target.tagName).toBe('INPUT');
    expect(target.value).toBe('10.99.0.2');

    // 点开下拉能看见默认本机与全部 Peer，即使当前框内已有值也不会被过滤隐藏
    await userEvent.click(within(drawer).getByRole('button', { name: '选择目标主机' }));
    // 名称为主、IP 为辅
    expect(screen.getAllByRole('option')[0]?.querySelector('.ui-combo-item-label')?.textContent).toBe('本机（默认）');
    expect(screen.getByRole('option', { name: /127\.0\.0\.1/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('option', { name: /127\.0\.0\.1/ }));
    expect(target.value).toBe('127.0.0.1');

    fireEvent.change(target, { target: { value: '10.20.30.40' } });
    expect(target.value).toBe('10.20.30.40');
  });

  it('保留端口与自环目标在表单层被拦截', async () => {
    await renderWireGuard();
    await userEvent.click((await screen.findAllByRole('button', { name: '添加转发' }))[0] as HTMLElement);

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');
    fireEvent.change(within(drawer).getByLabelText('名称'), { target: { value: 'web' } });
    fireEvent.change(within(drawer).getByLabelText('对外端口'), { target: { value: '8880' } });
    fireEvent.change(within(drawer).getByLabelText('目标主机'), { target: { value: '10.99.0.3' } });
    fireEvent.change(within(drawer).getByLabelText('目标端口'), { target: { value: '80' } });
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    expect(
      await within(drawer).findByText('该端口被 SSH、Caddy 或 Agent 占用，不能用于转发监听'),
    ).toBeTruthy();

    fireEvent.change(within(drawer).getByLabelText('对外端口'), { target: { value: '7001' } });
    fireEvent.change(within(drawer).getByLabelText('目标主机'), { target: { value: '127.0.0.1' } });
    fireEvent.change(within(drawer).getByLabelText('目标端口'), { target: { value: '7001' } });
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    expect(
      await within(drawer).findByText('目标端口与本机监听端口相同，会形成自环转发，请更换端口或目标地址'),
    ).toBeTruthy();
    expect(requests.some((item) => item.url.endsWith('/apps/port-forward') && item.init?.method === 'PUT')).toBe(
      false,
    );
  });

  it('应用失败展示 error.details', async () => {
    applyFails = true;
    currentApp = app(false, false);
    await renderWireGuard();
    await userEvent.click((await screen.findAllByRole('button', { name: '保存并生效' }))[0] as HTMLElement);

    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((dialog) => dialog.textContent?.includes('下发转发配置？'));
    if (!confirm) throw new Error('missing apply confirm');
    await userEvent.click(within(confirm).getByRole('button', { name: '保存并生效' }));

    expect((await screen.findAllByText('应用错误详情')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('监听端口冲突')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/"listenPort": 7001/)).length).toBeGreaterThan(0);
  });

  it('caddy 模式下端口转发卡保持可用，不被 WireGuard 模式锁死', async () => {
    nodeMode = 'caddy';
    await renderWireGuard();
    expect(await screen.findByText('端口转发')).toBeTruthy();
    expect(screen.queryByText('端口转发依赖 WireGuard，当前不可用')).toBeNull();
    const addBtn = (await screen.findAllByRole('button', { name: '添加转发' }))[0] as HTMLButtonElement;
    expect(addBtn.disabled).toBe(false);
  });

  it('isOrphanPeerTarget 精准识别 WG 网段内无对应 Peer 的孤儿转发目标（P3）', () => {
    const peers = [{ host: '10.99.0.2' }];
    expect(isOrphanPeerTarget('10.99.0.4', peers, '10.99.0.1/24')).toBe(true);
    expect(isOrphanPeerTarget('10.99.0.2', peers, '10.99.0.1/24')).toBe(false);
    expect(isOrphanPeerTarget('10.99.0.1', peers, '10.99.0.1/24')).toBe(false);
    expect(isOrphanPeerTarget('127.0.0.1', peers, '10.99.0.1/24')).toBe(false);
    expect(isOrphanPeerTarget('192.168.1.50', peers, '10.99.0.1/24')).toBe(false);
  });

  it('存在唯一孤儿转发规则时显示警告横幅并支持「停用失效转发」（P3）', async () => {
    wgPeersOverride = [];
    currentApp = {
      app: 'port-forward',
      schemaVersion: 1,
      config: {
        forwards: [
          {
            name: 'peer-app-2083',
            protocol: 'tcp',
            listenPort: 2083,
            targetHost: '10.99.0.4',
            targetPort: 8080,
            enabled: true,
            note: 'orphan',
          },
        ],
      },
      rev: 1,
      appliedRev: 1,
      updatedAt: NOW,
    };
    await renderWireGuard();
    expect(await screen.findByText('有 1 条端口转发指向已删除或未接入的 Peer')).toBeTruthy();
    expect(screen.getByRole('button', { name: '删除孤立转发' })).toBeTruthy();
    const disableBtn = screen.getByRole('button', { name: '仅停用' });
    await userEvent.click(disableBtn);

    await waitFor(() => {
      expect(requests.some((item) => item.url.endsWith('/apps/port-forward/apply'))).toBe(true);
    });
    expect(currentApp.config.forwards[0]?.enabled).toBe(false);

    // 停用后仍保留删除入口，点击「删除孤立转发」→ 确认后彻底移除规则
    await userEvent.click(screen.getByRole('button', { name: '删除孤立转发' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('删除 1 条孤立端口转发？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '确认删除转发' }));
    await waitFor(() => {
      expect(currentApp.config.forwards).toHaveLength(0);
    });
  });

  it('无规则且缺 socat 时隐藏添加转发与空表格，点击安装 socat 自动轮询完成后解锁', async () => {
    socatOk = false;
    emptyMode = true;
    currentApp = app(true);
    await renderWireGuard();
    expect(await screen.findByText('节点上还没有 socat')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加转发' })).toBeNull();
    expect(screen.queryByText('还没有转发规则')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '安装 socat' }));
    await waitFor(
      () => {
        expect(screen.queryByText('节点上还没有 socat')).toBeNull();
        expect(screen.getByText('还没有转发规则')).toBeTruthy();
        expect((screen.getAllByRole('button', { name: '添加转发' })[0] as HTMLButtonElement).disabled).toBe(false);
      },
      { timeout: 5000 },
    );
  });

  it('有历史转发规则但缺 socat 时保留列表但禁用添加转发按钮', async () => {
    socatOk = false;
    emptyMode = false;
    currentApp = app(false);
    await renderWireGuard();
    expect((await screen.findAllByText('ssh')).length).toBeGreaterThan(0);
    expect(await screen.findByText('节点上还没有 socat')).toBeTruthy();
    const addBtn = screen.getAllByRole('button', { name: '添加转发' })[0] as HTMLButtonElement;
    expect(addBtn.disabled).toBe(true);
  });

  it('启停转发乐观更新（PUT 尚未完成即变「停用」）并在 apply 失败时自动回滚并报错', async () => {
    applyFails = true;
    await renderWireGuard();
    const sshCell = (await screen.findAllByText('ssh'))[0];
    const sshRow = sshCell?.closest('tr');
    if (!sshRow) throw new Error('missing ssh row');
    expect(within(sshRow).getByText('生效')).toBeTruthy();

    holdNextPut = true;
    await userEvent.click(within(sshRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '启用/停用' }));

    // PUT 挂起期间：表格行已乐观切换为「停用」，且名称状态点出现脉动微反馈
    await waitFor(() => {
      expect(releaseHeldPut).not.toBeNull();
      const latestSshRow = screen.getAllByText('ssh')[0]?.closest('tr');
      expect(latestSshRow && within(latestSshRow).getByText('停用')).toBeTruthy();
      expect(latestSshRow?.querySelector('.ui-dot-pulse')).toBeTruthy();
    });
    expect(currentApp.config.forwards.find((f) => f.name === 'ssh')?.enabled).toBe(true);

    // 放行 PUT 后，plan 失败触发 D1 与 UI 双重回滚并展示报错，同时清除脉动
    releaseHeldPut?.();
    expect((await screen.findAllByText('监听端口冲突')).length).toBeGreaterThan(0);
    await waitFor(() => {
      const latestSshRow = screen.getAllByText('ssh')[0]?.closest('tr');
      expect(latestSshRow && within(latestSshRow).queryByText('停用')).toBeNull();
      expect(latestSshRow?.querySelector('.ui-dot-pulse')).toBeNull();
    });
    expect(currentApp.config.forwards.find((f) => f.name === 'ssh')?.enabled).toBe(true);
  });

  it('端口池超过 8 个空闲端口时，添加转发「对外端口」默认带入首个空闲并完整下拉全部端口', async () => {
    nodeOpenPortsOverride = [
      { port: '8440-8450', proto: 'tcp', note: 'pool-1' },
      { port: '9000-9008', proto: 'tcp', note: 'pool-2' },
    ];
    await renderWireGuard();
    await userEvent.click((await screen.findAllByRole('button', { name: '添加转发' }))[0] as HTMLElement);

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');
    const portInput = within(drawer).getByLabelText(/^对外端口/) as HTMLInputElement;
    // 默认带入首个可用空闲端口
    expect(portInput.value).toBe('8440');

    await userEvent.click(within(drawer).getByRole('button', { name: '选择对外端口' }));
    expect(screen.getByRole('option', { name: /^8448\b/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /^9008\b/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('option', { name: /^9008\b/ }));
    expect(portInput.value).toBe('9008');
  });

  it('目标端口在指向 127.0.0.1 时仅显示 Caddy 站点端口且精简主界面字段', async () => {
    caddySitesOverride = [
      { name: 'hermes-app', domain: 'ali.16666.cyou', listenPort: 8440, enabled: true },
      { name: 'disabled-app', domain: 'off.example.com', listenPort: 8449, enabled: false },
    ];
    await renderWireGuard();
    await userEvent.click((await screen.findAllByRole('button', { name: '添加转发' }))[0] as HTMLElement);

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');

    // 新建主表单精简：启用隐藏，监听地址/备注收纳进「高级」
    expect(within(drawer).queryByText('监听地址')).toBeNull();
    expect(within(drawer).queryByText('备注')).toBeNull();
    expect(within(drawer).queryByText('启用')).toBeNull();
    expect(within(drawer).getByRole('group', { name: '协议' })).toBeTruthy();

    await userEvent.click(await within(drawer).findByRole('button', { name: '选择目标端口' }));
    expect(await screen.findByRole('option', { name: /8440.*hermes-app/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /^22\b/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /^2019\b/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /^2053\b/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /^8449\b/ })).toBeNull();

    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    expect(within(drawer).getByLabelText('监听地址')).toBeTruthy();
    expect(within(drawer).getByLabelText(/^备注/)).toBeTruthy();
  });
});
