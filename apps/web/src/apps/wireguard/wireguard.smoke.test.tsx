// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../../app/router';

const NOW = Math.floor(Date.now() / 1000);
const PEER_KEY = 'A'.repeat(43) + '=';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const DEFAULT_ENDPOINT = 'vpn.example.dev:51820';

const configRecord = (
  rev: number,
  appliedRev: number,
  peers: unknown[],
  publicEndpoint: string = DEFAULT_ENDPOINT,
) => ({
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
      publicEndpoint,
      postUp: '',
      postDown: '',
    },
    peers,
  },
  rev,
  appliedRev,
  updatedAt: NOW,
});

const peerConfig = {
  name: 'pixel-8',
  publicKey: PEER_KEY,
  privateKey: 'PRIV',
  allowedIps: ['10.99.0.2/32'],
  keepalive: 25,
  endpoint: null,
  enabled: true,
};

function wireGuardState(withPeer: boolean, rotations: unknown[] = []) {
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
          status: {
            installed: true,
            running: true,
            interface: 'wg0',
            peers: withPeer
              ? [
                  {
                    name: 'pixel-8',
                    publicKey: PEER_KEY,
                    allowedIps: ['10.99.0.2/32'],
                    enabled: true,
                    endpoint: '203.0.113.5:51820',
                    latestHandshake: NOW - 30,
                    online: true,
                    rx: 12 * 1024 * 1024,
                    tx: 4 * 1024 * 1024,
                    keepalive: 25,
                  },
                ]
              : [],
            rotations,
          },
        },
      ],
      ports: [],
    },
  };
}

const NEW_PEER_KEY = 'B'.repeat(43) + '=';

const expiredRotation = {
  peer: 'pixel-8',
  interface: 'wg0',
  state: 'expired',
  oldPublicKey: PEER_KEY,
  newPublicKey: NEW_PEER_KEY,
  allowedIps: ['10.99.0.2/32'],
  startedAt: NOW - 8 * 24 * 3600,
  cutoverAt: null,
  graceUntil: null,
  expiredAt: NOW - 24 * 3600,
  expiresAt: NOW - 24 * 3600,
  latestHandshake: 0,
  online: false,
};

function mockApi(options: {
  peers: unknown[];
  rev: number;
  appliedRev: number;
  state?: () => unknown;
  /** 是否已保存 WireGuard 面板配置（false 时模拟未纳管状态）。 */
  configExists?: boolean;
  /** 接口公网地址；空串用于验证「没填公网地址时导出只给引导，不打 Agent」。 */
  publicEndpoint?: string;
  mode?: 'wg' | 'caddy';
  nodeOverrides?: {
    endpoint?: string;
    accessMode?: 'domain' | 'tunnel' | 'ip';
    domain?: string | null;
  };
  publicIp?: string | null;
  pkgInstall?: boolean;
  onTaskPoll?: (taskId: string, pollCount: number) => 'pending' | 'running' | 'done' | 'error';
  applyError?: string;
  appsResponse?: () => { adapters: unknown[]; adaptersError: string | null };
}) {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  let taskPolls = 0;
  // 有状态配置：PUT 保存后，后续 GET 返回最新 rev/peers（模拟 D1 写后读）
  const store = {
    peers: [...options.peers],
    rev: options.rev,
    appliedRev: options.appliedRev,
    publicEndpoint: options.publicEndpoint,
    deleted: false,
    enabled: true,
  };
  const tyoNode = {
    id: 'tyo-1',
    name: 'tyo-1',
    endpoint: options.nodeOverrides?.endpoint ?? 'https://203.0.113.10:8880',
    accessMode: options.nodeOverrides?.accessMode,
    domain: options.nodeOverrides?.domain ?? null,
    tunnelEndpoint: null,
    liveEndpoint: 'https://hub.example.com',
    preferredRoute: 'direct',
    status: 'online',
    lastSeenAt: NOW,
    createdAt: 1,
    updatedAt: 2,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url.endsWith('/apps/wireguard') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as {
          config?: { peers?: unknown[]; interface?: { publicEndpoint?: string }; enabled?: boolean };
        };
        if (body.config?.peers) store.peers = body.config.peers;
        if (typeof body.config?.enabled === 'boolean') store.enabled = body.config.enabled;
        if (typeof body.config?.interface?.publicEndpoint === 'string') {
          store.publicEndpoint = body.config.interface.publicEndpoint;
        }
        store.rev += 1;
        return json({
          app: configRecord(store.rev, store.appliedRev, store.peers, store.publicEndpoint),
        });
      }
      if (url.endsWith('/apps/wireguard/revisions')) {
        return json({
          revisions: [
            {
              app: 'wireguard',
              rev: store.rev,
              config: { peers: store.peers },
              note: 'init',
              createdAt: NOW - 60,
            },
          ],
        });
      }
      if (url.endsWith('/apps/wireguard') && init?.method === 'DELETE') {
        store.deleted = true;
        return json({ ok: true, deleted: true });
      }
      if (url.endsWith('/apps/wireguard/install')) {
        return json({ ok: true, taskId: 'task-wg-install' });
      }
      if (url.endsWith('/apps/wireguard/uninstall')) {
        return json({ ok: true, taskId: 'task-wg-uninstall' });
      }
      if (url.startsWith('/api/v1/nodes/tyo-1/tasks/')) {
        const taskId = url.split('/').pop() ?? '';
        taskPolls += 1;
        const state = options.onTaskPoll ? options.onTaskPoll(taskId, taskPolls) : 'done';
        return json({
          ok: true,
          task: {
            id: taskId,
            app: 'wireguard',
            action: taskId.includes('uninstall') ? 'uninstall' : 'install',
            state,
            progress: state === 'done' ? 100 : 50,
            logs: [state === 'done' ? '完成' : '执行中'],
            createdAt: NOW,
            updatedAt: NOW,
            ...(state === 'done' ? { result: { ok: true } } : {}),
          },
        });
      }
      if (url.endsWith('/apps/wireguard/apply')) {
        if (options.applyError) {
          return json({ ok: false, error: { code: 'validation_failed', message: options.applyError } });
        }
        store.appliedRev = store.rev;
        return json({ ok: true, appliedRev: store.rev });
      }
      if (url.endsWith('/apps/wireguard/cancel_rotation')) {
        return json({
          ok: true,
          peer: 'pixel-8',
          state: 'active',
          cards: [{ title: '超时轮换已清理', value: '已在面板恢复旧公钥。', copy: false }],
          client: { privateKey: 'OLDPRIVATE' },
        });
      }
      if (url.endsWith('/apps/wireguard/rotate_peer')) {
        return json({
          ok: true,
          state: 'pending',
          result: {
            cards: [
              {
                title: '客户端配置',
                value: '[Interface]\nPrivateKey = NEWPRIVATEKEY\nAddress = 10.99.0.2/32\n',
                copy: true,
              },
            ],
          },
          rotation: {
            peer: 'pixel-8',
            interface: 'wg0',
            state: 'pending',
            oldPublicKey: PEER_KEY,
            newPublicKey: 'B'.repeat(43) + '=',
            allowedIps: ['10.99.0.2/32'],
            startedAt: NOW,
            cutoverAt: null,
            graceUntil: null,
            expiresAt: NOW + 7 * 24 * 3600,
            latestHandshake: 0,
            online: false,
          },
          client: { privateKey: 'NEWPRIVATEKEY' },
        });
      }
      if (url === '/api/v1/nodes') {
        return json({ nodes: [tyoNode] });
      }
      if (url === '/api/v1/nodes/tyo-1') {
        return json({ node: tyoNode });
      }
      if (url.endsWith('/apps/wireguard/client_config')) {
        return json({
          ok: true,
          peer: 'pixel-8',
          result: {
            cards: [
              {
                title: '客户端配置',
                value: '[Interface]\nPrivateKey = PRIVATEKEY\nAddress = 10.99.0.2/32\n',
                copy: true,
              },
            ],
          },
          client: { privateKey: 'PRIVATEKEY' },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard') {
        if (options.configExists === false || store.deleted) return json({ error: { code: 'not_found', message: '未找到' } }, 404);
        return json({
          app: configRecord(store.rev, store.appliedRev, store.peers, store.publicEndpoint),
        });
      }
      if (url.endsWith('/apps/wireguard/peer_install_script')) {
        return json({
          ok: true,
          peer: 'pixel-8',
          result: {
            cards: [
              { title: '安装脚本', value: '#!/usr/bin/env bash\necho wg-install-script\n', copy: true },
            ],
          },
        });
      }
      if (url.endsWith('/apps/wireguard/peer_uninstall_script')) {
        return json({
          ok: true,
          peer: 'pixel-8',
          result: {
            cards: [
              { title: '卸载脚本', value: '#!/usr/bin/env bash\necho wg-uninstall-script\n', copy: true },
            ],
          },
        });
      }
      if (url === '/api/v1/bootstrap') {
        return json({
          url: 'https://panel.example.com/api/v1/bootstrap/bt_wg_1234567890abcdef',
          command:
            "curl -fsSL 'https://panel.example.com/api/v1/bootstrap/bt_wg_1234567890abcdef' | sudo bash",
          expiresAt: NOW + 7200,
        });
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
      if (url === '/api/v1/nodes/tyo-1/mode') {
        const mode = options.mode ?? 'wg';
        return json({
          nodeId: 'tyo-1',
          mode,
          target: mode === 'wg' ? 'caddy' : 'wg',
          reachable: true,
          blockers: [],
          warnings: [],
          checkedAt: NOW,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps' || url === '/api/v1/nodes/tyo-1/apps?force=1') {
        const extra = options.appsResponse?.();
        return json({
          apps: [
            ...(options.configExists === false || store.deleted
              ? []
              : [configRecord(store.rev, store.appliedRev, store.peers, store.publicEndpoint)]),
            {
              app: 'port-forward',
              schemaVersion: 1,
              config: { forwards: [] },
              rev: 1,
              appliedRev: 1,
              updatedAt: NOW,
            },
          ],
          adapters: extra?.adapters ?? [
            {
              name: 'wireguard',
              version: '1.2.0',
              api: 1,
              ...(options.pkgInstall ? { capabilities: { pkgInstall: true } } : {}),
            },
            { name: 'port-forward', version: '1.0.0', api: 1 },
          ],
          adaptersError: extra?.adaptersError ?? null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/overview') {
        const statePayload = (options.state ? options.state() : wireGuardState(options.peers.length > 0)) as Record<string, unknown>;
        const mode = options.mode ?? 'wg';
        return json({
          node: tyoNode,
          ...statePayload,
          mode: {
            nodeId: 'tyo-1',
            mode,
            target: mode === 'wg' ? 'caddy' : 'wg',
            reachable: true,
            blockers: [],
            warnings: [],
            checkedAt: NOW,
          },
          overview: {
            apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
            peers: { enabled: false, online: 0, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
            forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: null, tlsState: 'none' },
            host: null,
            publicIp: options.publicIp ?? null,
            managedServices: [],
            failedUnits: null,
          },
        });
      }
      return json({});
    }),
  );
  return calls;
}

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderWireGuard(path = '/hubs/tyo-1/wireguard') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

async function openPeerRowMenu(name: string) {
  const row = (await screen.findAllByText(name))
    .map((el) => el.closest('tr'))
    .find((tr): tr is HTMLTableRowElement => tr !== null);
  if (!row) throw new Error(`missing row for ${name}`);
  await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
}

describe('WireGuard 页', () => {
  it('列表展示客户端、状态与未应用同步状态', async () => {
    mockApi({ peers: [peerConfig], rev: 2, appliedRev: 1 });
    await renderWireGuard();

    expect(await screen.findByRole('heading', { name: '网络' })).toBeTruthy();
    expect((await screen.findAllByText('pixel-8')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('有未生效的改动').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '添加 Peer' })).toBeTruthy();
    expect(screen.getByText('最新握手')).toBeTruthy();
  });

  it('空状态显示添加客户端入口', async () => {
    mockApi({ peers: [], rev: 1, appliedRev: 1 });
    await renderWireGuard();

    expect(await screen.findByText('还没有 Peer')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '添加 Peer' }).length).toBeGreaterThan(0);
  });

  it('wireguard-tools 未安装：中性说明，不是告警横幅', async () => {
    mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.0.0',
                appliedRev: 1,
                status: { installed: false, running: false, interface: 'wg0', peers: [], rotations: [] },
              },
            ],
          },
        };
      },
    });
    await renderWireGuard();

    const title = await screen.findByText('节点上尚未安装 WireGuard');
    const banner = title.closest('.ui-banner');
    expect(banner?.className).toContain('ui-banner-neutral');
    expect(banner?.className).not.toContain('ui-banner-warn');
  });

  const openPeerAdvancedRedeploy = async (name: string) => {
    await userEvent.click(screen.getAllByText(name)[0]!);
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');
    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    await userEvent.click(within(drawer).getByRole('button', { name: '重新安装' }));
  };

  it('Peer 行内菜单不再出现导出配置，统一从「高级 → 重新安装」打开并默认展示一键安装与 .conf', async () => {
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerRowMenu('pixel-8');
    expect(screen.queryByRole('menuitem', { name: '导出配置' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '重新安装' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '重新部署' })).toBeNull();
    await userEvent.keyboard('{Escape}');

    await openPeerAdvancedRedeploy('pixel-8');

    expect(await screen.findByText('重新安装 Peer')).toBeTruthy();
    expect(await screen.findByText(/bootstrap\/bt_wg_/)).toBeTruthy();
    expect(screen.getAllByText(/请勿通过不安全渠道发送/).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('tab', { name: '客户端 .conf' }));
    expect(screen.queryByText(/PrivateKey = PRIVATEKEY/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '显示二维码' }));
    expect(await screen.findByText(/PrivateKey = PRIVATEKEY/)).toBeTruthy();
  });

  // 2026-11-20 走查：没填公网地址时重新部署必然失败，先把原因摆出来，不要等 Agent 报原始错误。
  it('缺公网地址时重新部署：只给引导，不调用 Agent 生成配置', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1, publicEndpoint: '' });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerAdvancedRedeploy('pixel-8');

    expect(await screen.findByText(/还没有填公网地址/)).toBeTruthy();
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/apps/wireguard/client_config'))).toBe(false);
    });
  });

  // B-1：暂存态（有未应用的改动）重新部署不走 Agent，显示引导而不是「peer 不存在」。
  it('暂存态重新部署：不调用 Agent，展示引导与去应用入口', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 2, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerAdvancedRedeploy('pixel-8');

    expect(await screen.findByText('该 Peer 尚未下发到节点')).toBeTruthy();
    expect(screen.getByRole('button', { name: '去生效配置' })).toBeTruthy();
    // 不允许出现原始「peer 不存在」文案
    expect(screen.queryByText(/peer 不存在/)).toBeNull();
    // 暂存态不得触发任何 Agent 侧导出动作
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/apps/wireguard/client_config'))).toBe(false);
      expect(calls.some((call) => call.url.includes('/apps/wireguard/peer_install_script'))).toBe(
        false,
      );
    });
  });

  // B-1：已应用态重新部署走 Agent，正常展示一键命令与 .conf（与暂存态互为对照路径）。
  it('已应用态重新部署：调用 Agent 拿到脚本与 .conf，不出现暂存引导', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerAdvancedRedeploy('pixel-8');

    expect(await screen.findByText(/bootstrap\/bt_wg_/)).toBeTruthy();
    expect(screen.queryByText('该 Peer 尚未下发到节点')).toBeNull();
    expect(screen.queryByText(/peer 不存在/)).toBeNull();
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/apps/wireguard/client_config'))).toBe(true);
      expect(calls.some((call) => call.url.includes('/apps/wireguard/peer_install_script'))).toBe(true);
    });
  });

  // B-1 审计原始场景：新建 Peer 只点「保存」（未应用）→ 自动弹出的导出抽屉必须走
  // 暂存引导而不是调 Agent 报「peer 不存在」。回归点：openExport 闭包里的 unapplied
  // 是保存前的旧值，必须改读 queryClient 最新配置态。
  it('保存新 Peer 后自动打开导出：暂存引导且不调 Agent', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await userEvent.click(screen.getByRole('button', { name: '添加 Peer' }));
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');
    await userEvent.type(within(drawer).getByLabelText('名称'), 'new-peer');
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    expect(await screen.findByText('该 Peer 尚未下发到节点')).toBeTruthy();
    expect(screen.getByRole('button', { name: '去生效配置' })).toBeTruthy();
    expect(screen.queryByText(/peer 不存在/)).toBeNull();
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/apps/wireguard/client_config'))).toBe(false);
      expect(calls.some((call) => call.url.includes('/apps/wireguard/peer_install_script'))).toBe(
        false,
      );
    });
  });

  it('新建 Peer 默认「仅 Hub」：可达范围与出网方式都是安全值', async () => {
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await userEvent.click(screen.getByRole('button', { name: '添加 Peer' }));
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');

    // 默认必须是仅 Hub（新建 Peer 不该被动看到别人），出网方式收进高级区且默认安全值
    const reachGroup = within(drawer).getByRole('group', { name: '可达范围' });
    expect(within(reachGroup).getByRole('button', { name: '仅 Hub' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    expect(within(drawer).getByLabelText('出网方式').getAttribute('data-value')).toBe('internal');
  });

  it('「全部流量走 Hub」置灰不可选（出网问题未解决前不开放）', async () => {
    // 2026-11-16 真机验证：经 Hub 出网不通，根因未定位。
    // 留一个坏选项比没有更糟 —— 置灰并给出原因，而不是让用户踩到断网。
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await userEvent.click(screen.getByRole('button', { name: '添加 Peer' }));
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');

    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    const select = within(drawer).getByLabelText('出网方式');
    await userEvent.click(select);
    const option = (await screen.findByRole('option', { name: /暂不可用/ })) as HTMLButtonElement;
    expect(option).toBeTruthy();
    expect(option.disabled).toBe(true);

    // 点击被禁用的选项不会改变值，也不会弹确认框
    await userEvent.click(option);
    expect(select.getAttribute('data-value')).toBe('internal');
  });

  it('Peer 抽屉高级区可发起轮换密钥，确认按钮禁用', async () => {
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    // 行内菜单打开编辑抽屉，轮换入口收进「高级」折叠区（ui-redesign §2.4）
    await openPeerRowMenu('pixel-8');
    await userEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');
    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    await userEvent.click(within(drawer).getByRole('button', { name: '轮换密钥' }));

    const confirmDialog = (await screen.findAllByRole('dialog')).at(-1);
    if (!confirmDialog) throw new Error('missing rotate confirm');
    expect(within(confirmDialog).getByText('轮换密钥 pixel-8？')).toBeTruthy();
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '轮换密钥' }));

    expect(await screen.findByText('等待新设备握手')).toBeTruthy();
    expect(screen.queryByText(/NEWPRIVATEKEY/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '显示二维码' }));
    expect(await screen.findByText(/NEWPRIVATEKEY/)).toBeTruthy();
    const confirmButton = await screen.findByRole('button', { name: '确认完成' });
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
  });

  it('超时轮换横幅可一键恢复旧公钥并回写仓库', async () => {
    // R2：D1 已写回新钥对（rotate 立即写回），超时后横幅提示，恢复按钮回写旧钥。
    const writtenBackPeer = { ...peerConfig, publicKey: NEW_PEER_KEY, privateKey: 'NEWPRIVATE' };
    const calls = mockApi({
      peers: [writtenBackPeer],
      rev: 2,
      appliedRev: 1,
      state: () => wireGuardState(true, [expiredRotation]),
    });
    await renderWireGuard();

    expect(await screen.findByText('换钥已超时取消')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: '恢复旧公钥' }));

    const cancel = calls.find((call) => call.url.endsWith('/apps/wireguard/cancel_rotation'));
    expect(cancel).toBeTruthy();
    const put = calls.find((call) => call.url.endsWith('/apps/wireguard') && call.method === 'PUT');
    expect(put).toBeTruthy();
    const body = put?.body as { config?: { peers?: Array<Record<string, unknown>> } };
    const restored = body.config?.peers?.find((peer) => peer.name === 'pixel-8');
    expect(restored?.publicKey).toBe(PEER_KEY);
    expect(restored?.privateKey).toBe('OLDPRIVATE');
  });

  it('删除 Peer：确认后直接删配置，不再调用本机清理', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerRowMenu('pixel-8');
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除 Peer' }));

    const confirmDialog = (await screen.findAllByRole('dialog')).at(-1);
    if (!confirmDialog) throw new Error('missing delete confirm');
    expect(within(confirmDialog).getByText('删除 Peer pixel-8？')).toBeTruthy();
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '删除 Peer' }));

    expect(calls.some((call) => call.url.endsWith('/apps/host-ops/call'))).toBe(false);
    const put = calls.find((call) => call.url.endsWith('/apps/wireguard') && call.method === 'PUT');
    expect(put).toBeTruthy();
    const body = put?.body as { config?: { peers?: unknown[] } };
    expect(body.config?.peers).toEqual([]);
    expect(await screen.findByText('已删除 pixel-8')).toBeTruthy();
  });

  it('旧 /peers 暗路由 302 到网络页', async () => {
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    const router = await renderWireGuard('/hubs/tyo-1/peers');

    expect(await screen.findByRole('heading', { name: '网络' })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/hubs/tyo-1/wireguard');
  });

  it('未启用 WG 且无 Peer 时（caddy 模式）：页面不出现任何 Peer/WireGuard 文案，仍保留端口转发卡', async () => {
    mockApi({ peers: [], rev: 1, appliedRev: 1, mode: 'caddy' });
    const { container } = await (async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const router = createAppRouter(
        queryClient,
        createMemoryHistory({ initialEntries: ['/hubs/tyo-1/wireguard'] }),
      );
      const utils = render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      return utils;
    })();
    expect(await screen.findByRole('heading', { name: '网络' })).toBeTruthy();
    expect(await screen.findByText('端口转发')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加 Peer' })).toBeNull();
    const content = container.querySelector('.ui-hub-content')?.textContent ?? '';
    expect(content).not.toMatch(/peer/i);
    expect(content).not.toMatch(/wireguard/i);
  });

  it('节点已有运行中 WireGuard 但面板未配置时：展示未纳管标题，且等待配置加载不闪烁', async () => {
    mockApi({ peers: [], rev: 1, appliedRev: 1, configExists: false });
    await renderWireGuard();

    expect(await screen.findByText('面板尚未纳管节点上的 WireGuard')).toBeTruthy();
    expect(screen.getByText(/节点上已有运行中的 WireGuard 接口/)).toBeTruthy();
  });

  it('0-Peer 且公网地址为空时不再展示劝切 Caddy 网关横幅，也不误报公网地址未配置', async () => {
    mockApi({ peers: [], rev: 1, appliedRev: 1, publicEndpoint: '', mode: 'wg' });
    await renderWireGuard();

    expect(await screen.findByText('还没有 Peer')).toBeTruthy();
    expect(screen.queryByText('当前尚未接入任何 Peer')).toBeNull();
    expect(screen.queryByRole('link', { name: '切换为 Caddy 网关' })).toBeNull();
    expect(screen.queryByText('公网地址未配置')).toBeNull();
  });

  it('接口设置公网地址留空时自动带入节点 IP 并随监听端口联动，关闭不误报未保存', async () => {
    const calls = mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      publicEndpoint: '',
      nodeOverrides: { accessMode: 'ip', endpoint: 'http://203.0.113.10:8880' },
    });
    await renderWireGuard();

    await userEvent.click(await screen.findByRole('button', { name: '接口设置' }));
    const drawer = await screen.findByRole('dialog');
    const endpointInput = within(drawer).getByLabelText('公网地址') as HTMLInputElement;
    const portInput = within(drawer).getByLabelText('监听端口') as HTMLInputElement;
    expect(endpointInput.value).toBe('203.0.113.10:51820');
    expect(within(drawer).getByText(/已按节点 IP 与监听端口自动填入/)).toBeTruthy();

    await userEvent.clear(portInput);
    await userEvent.type(portInput, '5000');
    expect((within(drawer).getByLabelText('公网地址') as HTMLInputElement).value).toBe(
      '203.0.113.10:5000',
    );

    const saveBtn = within(drawer).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await userEvent.click(saveBtn);

    await waitFor(() => {
      const put = calls.find((call) => call.url.endsWith('/apps/wireguard') && call.method === 'PUT');
      expect(put).toBeTruthy();
      const body = put?.body as { config?: { interface?: { listenPort?: number; publicEndpoint?: string } } };
      expect(body.config?.interface?.listenPort).toBe(5000);
      expect(body.config?.interface?.publicEndpoint).toBe('203.0.113.10:5000');
    });
  });

  it('接口设置域名节点预填带 Cloudflare 提示，未手改直接点取消无未保存警告', async () => {
    mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      publicEndpoint: '',
      nodeOverrides: {
        accessMode: 'domain',
        domain: 'wg.example.com',
        endpoint: 'https://wg.example.com:8443',
      },
    });
    await renderWireGuard();

    await userEvent.click(await screen.findByRole('button', { name: '接口设置' }));
    const drawer = await screen.findByRole('dialog');
    expect((within(drawer).getByLabelText('公网地址') as HTMLInputElement).value).toBe(
      'wg.example.com:51820',
    );
    expect(within(drawer).getByText(/Cloudflare 代理/)).toBeTruthy();

    await userEvent.click(within(drawer).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(/未保存/)).toBeNull();
  });

  it('编辑 Peer 可达范围并保存后重新打开，回显仍保持已保存策略（不回退「Hub + 所有 Peer」）', async () => {
    const calls = mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerRowMenu('pixel-8');
    await userEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));

    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');
    const reachGroup = within(drawer).getByRole('group', { name: '可达范围' });
    expect(within(reachGroup).getByRole('button', { name: 'Hub + 所有 Peer' }).getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(within(reachGroup).getByRole('button', { name: '仅 Hub' }));
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      const put = calls.find((call) => call.url.endsWith('/apps/wireguard') && call.method === 'PUT');
      expect(put).toBeTruthy();
      const body = put?.body as { config?: { peers?: Array<Record<string, unknown>> } };
      expect(body.config?.peers?.[0]?.reach).toBe('hub');
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await openPeerRowMenu('pixel-8');
    await userEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));
    const reopened = (await screen.findAllByRole('dialog')).at(-1);
    if (!reopened) throw new Error('missing reopened peer drawer');
    const reopenedGroup = within(reopened).getByRole('group', { name: '可达范围' });
    expect(within(reopenedGroup).getByRole('button', { name: '仅 Hub' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('0168-hk 回归：域名节点公网地址留空时首添 Peer 自动带入公网 IP:51820 且无报错', async () => {
    const calls = mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      publicEndpoint: '',
      publicIp: '116.204.132.175',
      nodeOverrides: {
        accessMode: 'domain',
        domain: 'hk.16666.cyou',
        endpoint: 'https://hk.16666.cyou:2053',
      },
    });
    await renderWireGuard();

    await userEvent.click(await screen.findByRole('button', { name: '添加 Peer' }));
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing peer drawer');
    await userEvent.type(within(drawer).getByLabelText('名称'), 'light');
    await userEvent.click(within(drawer).getByRole('button', { name: '保存并生效' }));

    await waitFor(() => {
      const put = calls.find((call) => call.url.endsWith('/apps/wireguard') && call.method === 'PUT');
      expect(put).toBeTruthy();
      const body = put?.body as { config?: { interface?: { publicEndpoint?: string } } };
      expect(body.config?.interface?.publicEndpoint).toBe('116.204.132.175:51820');
    });
    expect(screen.queryByText(/还没有填公网地址/)).toBeNull();
  });

  it('重新安装 Peer 抽屉仅展示一键安装与 .conf（移除卸载脚本 tab）', async () => {
    mockApi({ peers: [peerConfig], rev: 1, appliedRev: 1 });
    await renderWireGuard();
    await screen.findAllByText('pixel-8');

    await openPeerAdvancedRedeploy('pixel-8');
    expect(await screen.findByText(/bootstrap\/bt_wg_/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '查看完整脚本内容' }));
    expect(await screen.findByText(/echo wg-install-script/)).toBeTruthy();

    expect(screen.queryByRole('tab', { name: '卸载脚本' })).toBeNull();

    await userEvent.click(screen.getByRole('tab', { name: '客户端 .conf' }));
    expect(screen.queryByText(/PrivateKey = PRIVATEKEY/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '显示二维码' }));
    expect(await screen.findByText(/PrivateKey = PRIVATEKEY/)).toBeTruthy();
  });

  it('缺 iptables 时显示依赖提示；点击「重新安装」完成后自动 apply 恢复接口', async () => {
    let fixed = false;
    const calls = mockApi({
      peers: [peerConfig],
      rev: 2,
      appliedRev: 1,
      pkgInstall: true,
      onTaskPoll: (_id, count) => {
        if (count >= 2) {
          fixed = true;
          return 'done';
        }
        return 'running';
      },
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.2.0',
                appliedRev: 1,
                status: fixed
                  ? { installed: true, missingDeps: [], running: true, interface: 'khc0', peers: [], rotations: [] }
                  : {
                      installed: false,
                      missingDeps: ['iptables'],
                      running: false,
                      interface: null,
                      peers: [],
                      rotations: [],
                    },
              },
            ],
          },
        };
      },
    });

    await renderWireGuard();
    expect(await screen.findByText(/节点缺少运行依赖（iptables）/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '重新安装' }));

    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '开始重新安装' }));

    await waitFor(
      () => {
        expect(calls.some((c) => c.url.endsWith('/apps/wireguard/install'))).toBe(true);
        expect(calls.some((c) => c.url.endsWith('/apps/wireguard/apply'))).toBe(true);
      },
      { timeout: 4000 },
    );
  });

  it('页头移除更多操作按钮，接口设置「高级」仅保留暂停与重新安装（不含卸载）', async () => {
    const calls = mockApi({
      peers: [peerConfig],
      rev: 1,
      appliedRev: 1,
      pkgInstall: true,
    });
    await renderWireGuard();
    await screen.findByRole('heading', { name: '网络' });

    const pageHeader = screen.getByRole('heading', { name: '网络' }).closest('.ui-page-head') as HTMLElement | null;
    if (!pageHeader) throw new Error('missing page header');
    expect(within(pageHeader).queryByRole('button', { name: '更多操作' })).toBeNull();

    await userEvent.click(within(pageHeader).getByRole('button', { name: '接口设置' }));
    const ifaceDrawer = await screen.findByRole('dialog');
    await userEvent.click(within(ifaceDrawer).getByRole('button', { name: '高级' }));
    expect(within(ifaceDrawer).getByRole('button', { name: '暂停 WireGuard' })).toBeTruthy();
    expect(within(ifaceDrawer).getByRole('button', { name: '重新安装' })).toBeTruthy();
    expect(within(ifaceDrawer).queryByRole('button', { name: '卸载节点 WireGuard' })).toBeNull();

    await userEvent.click(within(ifaceDrawer).getByRole('button', { name: '暂停 WireGuard' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('暂停 tyo-1 上的 WireGuard 服务？')).toBeTruthy();
    expect(confirmDialog.textContent).toContain('将断开 1 个 Peer（其中 1 个最近在线）');
    const pauseBtn = within(confirmDialog).getByRole('button', { name: '确认暂停' }) as HTMLButtonElement;
    expect(pauseBtn.disabled).toBe(true);
    await userEvent.type(within(confirmDialog).getByPlaceholderText('tyo-1'), 'tyo-1');
    expect(pauseBtn.disabled).toBe(false);
    await userEvent.click(pauseBtn);

    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith('/apps/wireguard') && c.method === 'PUT');
      expect(put).toBeTruthy();
      expect((put?.body as { config?: { enabled?: boolean } })?.config?.enabled).toBe(false);
      expect(calls.some((c) => c.url.endsWith('/apps/wireguard/apply'))).toBe(true);
    });
  });

  it('未安装 WireGuard 且无 Peer 时隐藏空列表、禁用添加 Peer，并过滤添加转发里的 Peer 目标', async () => {
    mockApi({
      peers: [peerConfig],
      rev: 1,
      appliedRev: 1,
      pkgInstall: true,
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.2.0',
                status: { installed: false, missingDeps: ['wireguard-tools'], running: false, interface: null, peers: [], rotations: [] },
              },
              {
                name: 'port-forward',
                version: '1.2.1',
                status: { installed: true, socatAvailable: true, forwards: [] },
              },
            ],
          },
        };
      },
    });
    await renderWireGuard();
    expect(await screen.findByText('节点上尚未安装 WireGuard')).toBeTruthy();

    const pageHeader = screen.getByRole('heading', { name: '网络' }).closest('.ui-page-head') as HTMLElement | null;
    if (!pageHeader) throw new Error('missing page header');
    const addPeerBtn = within(pageHeader).getByRole('button', { name: '添加 Peer' }) as HTMLButtonElement;
    expect(addPeerBtn.disabled).toBe(true);
    expect(within(pageHeader).queryByRole('button', { name: '更多操作' })).toBeNull();

    // 添加转发目标主机下拉不应列出不可用的 WireGuard Peer
    await userEvent.click(screen.getAllByRole('button', { name: '添加转发' })[0] as HTMLElement);
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing forward drawer');
    await userEvent.click(within(drawer).getByRole('button', { name: '选择目标主机' }));
    expect(screen.queryByRole('option', { name: /pixel-8/ })).toBeNull();
  });

  it('未安装 WireGuard 且 0 Peer 时不渲染「还没有 Peer」空表重复引导', async () => {
    mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      pkgInstall: true,
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.2.0',
                status: { installed: false, missingDeps: ['wireguard-tools'], running: false, interface: null, peers: [], rotations: [] },
              },
            ],
          },
        };
      },
    });
    await renderWireGuard();
    expect(await screen.findByText('节点上尚未安装 WireGuard')).toBeTruthy();
    expect(screen.queryByText('还没有 Peer')).toBeNull();
  });

  it('沙箱只读 /etc/wireguard 时顶部高亮告警并给出修复入口；正常未配置态给出「配置接口」引导', async () => {
    mockApi({
      peers: [],
      rev: 0,
      appliedRev: 0,
      configExists: false,
      pkgInstall: true,
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.2.0',
                status: {
                  installed: true,
                  missingDeps: [],
                  running: false,
                  interface: null,
                  confDirPresent: true,
                  confDirWritable: false,
                  peers: [],
                  rotations: [],
                },
              },
            ],
          },
        };
      },
    });
    await renderWireGuard();
    expect(await screen.findByText('WireGuard 配置目录不可写（沙箱只读）')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新安装' })).toBeTruthy();
  });

  it('Hub「接口设置 → 高级 → 重新安装」确认后强制 install 并 apply；页头无更多操作按钮', async () => {
    const calls = mockApi({
      peers: [peerConfig],
      rev: 1,
      appliedRev: 1,
      pkgInstall: true,
    });
    await renderWireGuard();
    await screen.findByRole('heading', { name: '网络' });

    const pageHeader = screen.getByRole('heading', { name: '网络' }).closest('.ui-page-head') as HTMLElement | null;
    if (!pageHeader) throw new Error('missing page header');
    expect(within(pageHeader).queryByRole('button', { name: '更多操作' })).toBeNull();

    await userEvent.click(within(pageHeader).getByRole('button', { name: '接口设置' }));
    const ifaceDrawer = await screen.findByRole('dialog');
    await userEvent.click(within(ifaceDrawer).getByRole('button', { name: '高级' }));
    await userEvent.click(within(ifaceDrawer).getByRole('button', { name: '重新安装' }));

    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('重新安装 WireGuard？')).toBeTruthy();
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '开始重新安装' }));

    await waitFor(
      () => {
        expect(calls.some((c) => c.url.endsWith('/apps/wireguard/install'))).toBe(true);
        expect(calls.some((c) => c.url.endsWith('/apps/wireguard/apply'))).toBe(true);
      },
      { timeout: 4000 },
    );
  });

  it('首次接口改端口「保存并生效」使用首次下发文案；D1 保存成功但下发失败时关闭弹窗并在页顶展示真实错误', async () => {
    mockApi({
      peers: [],
      rev: 0,
      appliedRev: 0,
      configExists: false,
      pkgInstall: true,
      applyError: 'WireGuard 配置校验失败（wg-quick strip）（Permission denied）',
      state: () => {
        const base = wireGuardState(false);
        return {
          ...base,
          state: {
            ...base.state,
            adapters: [
              {
                name: 'wireguard',
                version: '1.2.0',
                status: {
                  installed: true,
                  missingDeps: [],
                  running: false,
                  interface: null,
                  confDirPresent: true,
                  confDirWritable: true,
                  peers: [],
                  rotations: [],
                },
              },
            ],
          },
        };
      },
    });
    await renderWireGuard();
    const configBtn = await screen.findByRole('button', { name: '配置接口' });
    await userEvent.click(configBtn);

    const drawer = await screen.findByRole('dialog');
    const portInput = within(drawer).getByLabelText(/监听端口/) as HTMLInputElement;
    await userEvent.clear(portInput);
    await userEvent.type(portInput, '51888');
    await userEvent.click(within(drawer).getByRole('button', { name: '保存并生效' }));

    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText(/首次下发将在节点上创建 WireGuard 接口/)).toBeTruthy();
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '立即生效' }));

    // 确认弹窗应关闭，且真实错误展示在页顶横幅里（不把用户困在弹窗里）
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(await screen.findByText(/Permission denied/)).toBeTruthy();
  });

  it('/adapters 返回 adaptersError 时展示「适配器列表不可用」与重试，绝不误报未安装适配器', async () => {
    let recover = false;
    mockApi({
      peers: [],
      rev: 1,
      appliedRev: 1,
      appsResponse: () =>
        recover
          ? {
              adapters: [
                { name: 'wireguard', version: '1.2.0', api: 1 },
                { name: 'port-forward', version: '1.0.0', api: 1 },
              ],
              adaptersError: null,
            }
          : {
              adapters: [],
              adaptersError: 'Hub 不可达（TCP 超时）',
            },
    });
    await renderWireGuard();

    expect((await screen.findAllByText('适配器列表不可用')).length).toBeGreaterThanOrEqual(2);
    expect((await screen.findAllByText('Hub 不可达（TCP 超时）')).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('节点未上报 WireGuard 适配器')).toBeNull();
    expect(screen.queryByText('节点未上报端口转发适配器')).toBeNull();

    // 点击重试透传 ?force=1 并恢复正常
    recover = true;
    const retryBtns = screen.getAllByRole('button', { name: '重试' });
    await userEvent.click(retryBtns[0]!);
    await waitFor(() => {
      expect(screen.queryByText('适配器列表不可用')).toBeNull();
    });
  });

  it('重新安装导出客户端 .conf 展示二维码且可切换隐藏，页头支持打开版本历史（#258 / #251）', async () => {
    mockApi({ peers: [peerConfig], rev: 2, appliedRev: 2 });
    await renderWireGuard();

    // #251 版本历史抽屉
    await userEvent.click(await screen.findByRole('button', { name: '版本历史' }));
    const revDrawer = await screen.findByRole('dialog');
    expect(within(revDrawer).getByText('v2')).toBeTruthy();
    await userEvent.click(within(revDrawer).getByRole('button', { name: '关闭' }));

    // #258 客户端 .conf 二维码展示与隐藏（统一从 Peer 抽屉 → 高级 → 重新安装进入）
    const table = await screen.findByRole('table');
    await userEvent.click(within(table).getByText('pixel-8'));
    const peerDrawer = await screen.findByRole('dialog');
    await userEvent.click(within(peerDrawer).getByRole('button', { name: '高级' }));
    await userEvent.click(within(peerDrawer).getByRole('button', { name: '重新安装' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('tab', { name: '客户端 .conf' }));
    // #262：二维码跟随 SecretField 默认遮挡，点击同一开关同步显隐明文与二维码
    expect(within(drawer).queryByRole('img', { name: 'WireGuard 客户端配置二维码' })).toBeNull();
    expect(within(drawer).queryByText(/PrivateKey = PRIVATEKEY/)).toBeNull();
    await userEvent.click(within(drawer).getByRole('button', { name: '显示二维码' }));
    expect(await within(drawer).findByRole('img', { name: 'WireGuard 客户端配置二维码' })).toBeTruthy();
    expect(await within(drawer).findByText(/PrivateKey = PRIVATEKEY/)).toBeTruthy();
    await userEvent.click(within(drawer).getByRole('button', { name: '隐藏二维码' }));
    expect(within(drawer).queryByRole('img', { name: 'WireGuard 客户端配置二维码' })).toBeNull();
    expect(within(drawer).queryByText(/PrivateKey = PRIVATEKEY/)).toBeNull();
  });
});
