// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../../app/router';

const NOW = Math.floor(Date.now() / 1000);
const KEY_A = 'A'.repeat(43) + '=';
const KEY_B = 'B'.repeat(43) + '=';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('WireGuard Peer 删除与卸载全闭环', () => {
  let wgPeers: Array<{
    name: string;
    publicKey: string;
    privateKey: string;
    allowedIps: string[];
    keepalive: number;
    endpoint: string | null;
    enabled: boolean;
  }>;
  let forwards: Array<{
    name: string;
    protocol: 'tcp' | 'udp';
    listenHost: string;
    listenPort: number;
    targetHost: string;
    targetPort: number;
    enabled: boolean;
    note: string;
  }>;
  let sites: Array<Record<string, unknown>>;
  let hostOpsPeers: Record<string, { enabled: boolean; host: string; port: number; user: string; hostKey: string }>;
  let fwLockout: boolean;
  let ticketCounter: number;
  let wgInstalled: boolean;
  let requests: Array<{ method: string; url: string; body?: unknown }>;

  beforeEach(() => {
    window.scrollTo = vi.fn();
    wgPeers = [
      {
        name: 'hk-nat',
        publicKey: KEY_A,
        privateKey: '',
        allowedIps: ['10.99.0.2/32'],
        keepalive: 25,
        endpoint: null,
        enabled: true,
      },
      {
        name: 'jp-nat',
        publicKey: KEY_B,
        privateKey: '',
        allowedIps: ['10.99.0.3/32'],
        keepalive: 25,
        endpoint: null,
        enabled: true,
      },
    ];
    forwards = [
      {
        name: 'hk-ssh',
        protocol: 'tcp',
        listenHost: '0.0.0.0',
        listenPort: 9000,
        targetHost: '10.99.0.2',
        targetPort: 22,
        enabled: true,
        note: '',
      },
      {
        name: 'local-fwd',
        protocol: 'tcp',
        listenHost: '0.0.0.0',
        listenPort: 9100,
        targetHost: '127.0.0.1',
        targetPort: 8080,
        enabled: true,
        note: '',
      },
    ];
    sites = [
      {
        name: 'hk-web',
        domain: 'hk.example.com',
        domains: ['hk.example.com'],
        listenPort: 443,
        kind: 'proxy',
        upstream: '10.99.0.2:8080',
        upstreams: ['10.99.0.2:8080'],
        sourcePeer: 'hk-nat',
        enabled: true,
        tls: { mode: 'auto', cert: '' },
      },
      {
        name: 'local-web',
        domain: 'local.example.com',
        domains: ['local.example.com'],
        listenPort: 443,
        kind: 'proxy',
        upstream: '127.0.0.1:3000',
        upstreams: ['127.0.0.1:3000'],
        enabled: true,
        tls: { mode: 'auto', cert: '' },
      },
    ];
    hostOpsPeers = {
      'hk-nat': {
        enabled: true,
        host: '10.99.0.2',
        port: 22,
        user: 'khcops',
        hostKey: 'ssh-ed25519 AAAAC3Nza',
      },
    };
    fwLockout = false;
    ticketCounter = 0;
    wgInstalled = true;
    requests = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, body });

      if (url.endsWith('/api/v1/auth/me')) {
        return json({ user: { name: 'admin' } });
      }
      if (url.endsWith('/api/v1/nodes/hub-1')) {
        return json({
          node: {
            id: 'hub-1',
            name: 'tokyo-hub',
            accessMode: 'domain',
            endpoint: 'https://tokyo.example.com:2053',
            domain: 'tokyo.example.com',
            tunnelEndpoint: null,
            liveEndpoint: 'https://tokyo.example.com:2053',
            preferredRoute: 'direct',
            status: 'online',
            lastSeenAt: NOW,
            agentVersion: '0.23.1',
            createdAt: NOW,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes')) {
        return json({
          nodes: [
            {
              id: 'hub-1',
              name: 'tokyo-hub',
              accessMode: 'domain',
              endpoint: 'https://tokyo.example.com:2053',
              domain: 'tokyo.example.com',
              tunnelEndpoint: null,
              liveEndpoint: 'https://tokyo.example.com:2053',
              preferredRoute: 'direct',
              status: 'online',
              lastSeenAt: NOW,
              agentVersion: '0.23.1',
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
        });
      }
      const statePayload = {
        reachable: true,
        route: 'direct',
        via: 'fetch',
        error: null,
        state: {
          host: { hostname: 'tokyo-hub' },
          adapters: [
            {
              name: 'wireguard',
              version: '1.0.0',
              appliedRev: 1,
              capabilities: { pkgInstall: true },
              status: {
                installed: wgInstalled,
                running: wgInstalled,
                interface: wgInstalled ? 'wg0' : null,
                peers: wgPeers.map((p) => ({
                  name: p.name,
                  publicKey: p.publicKey,
                  allowedIps: p.allowedIps,
                  enabled: p.enabled,
                  endpoint: '203.0.113.10:51820',
                  latestHandshake: NOW - 10,
                  online: true,
                  rx: 1024,
                  tx: 1024,
                  keepalive: 25,
                })),
                rotations: [],
              },
            },
            {
              name: 'port-forward',
              version: '1.0.0',
              appliedRev: 1,
              capabilities: { pkgInstall: true },
              status: {
                installed: true,
                socatAvailable: true,
                running: true,
                rules: forwards.map((f) => ({
                  name: f.name,
                  unit: `khc-forward-${f.name}.service`,
                  protocol: f.protocol,
                  listenHost: f.listenHost,
                  listenPort: f.listenPort,
                  targetHost: f.targetHost,
                  targetPort: f.targetPort,
                  enabled: f.enabled,
                  active: f.enabled,
                  error: null,
                })),
              },
            },
            {
              name: 'caddy-site',
              version: '1.0.0',
              appliedRev: 1,
              status: { installed: true, running: true, sites: [] },
            },
            {
              name: 'host-ops',
              version: '1.0.0',
              appliedRev: 1,
              status: { installed: true, peers: {} },
            },
          ],
          ports: [],
        },
      };

      if (url.endsWith('/api/v1/nodes/hub-1/mode')) {
        return json({
          nodeId: 'hub-1',
          mode: 'wg',
          target: 'caddy',
          reachable: true,
          blockers: [],
          warnings: [],
          checkedAt: NOW,
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/overview')) {
        return json({
          node: {
            id: 'hub-1',
            name: 'tokyo-hub',
            accessMode: 'domain',
            endpoint: 'https://tokyo.example.com:2053',
            domain: 'tokyo.example.com',
            tunnelEndpoint: null,
            liveEndpoint: 'https://tokyo.example.com:2053',
            preferredRoute: 'direct',
            status: 'online',
            lastSeenAt: NOW,
            agentVersion: '0.23.1',
            createdAt: NOW,
            updatedAt: NOW,
          },
          ...statePayload,
          mode: {
            nodeId: 'hub-1',
            mode: 'wg',
            target: 'caddy',
            reachable: true,
            blockers: [],
            warnings: [],
            checkedAt: NOW,
          },
          overview: {
            apps: { online: sites.length, total: sites.length, issues: [], staticCount: 0, redirectCount: 0, items: [] },
            peers: {
              enabled: wgInstalled,
              online: wgPeers.length,
              total: wgPeers.length,
              offline: [],
              interfaceName: wgInstalled ? 'wg0' : null,
              listenPort: wgInstalled ? 51820 : null,
              items: [],
            },
            forwards: { total: forwards.length, tcpCount: forwards.length, udpCount: 0, items: [] },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: 60, tlsState: 'verified' },
            host: null,
            publicIp: null,
            managedServices: [],
            failedUnits: null,
          },
        });
      }
      if (url.includes('/api/v1/nodes/hub-1/state')) {
        return json(statePayload);
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps')) {
        return json({
          apps: [
            { app: 'wireguard', schemaVersion: 1, config: { peers: wgPeers }, rev: 1, appliedRev: 1, updatedAt: NOW },
            { app: 'port-forward', schemaVersion: 1, config: { forwards }, rev: 1, appliedRev: 1, updatedAt: NOW },
            { app: 'caddy-site', schemaVersion: 1, config: { sites }, rev: 1, appliedRev: 1, updatedAt: NOW },
            { app: 'host-ops', schemaVersion: 1, config: { peers: hostOpsPeers }, rev: 1, appliedRev: 1, updatedAt: NOW },
          ],
          adapters: [
            { name: 'wireguard', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'port-forward', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'caddy-site', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'host-ops', version: '1.0.0', api: 1 },
          ],
          adaptersError: null,
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/wireguard') && method === 'GET') {
        return json({
          app: {
            app: 'wireguard',
            schemaVersion: 1,
            config: {
              interface: {
                name: 'wg0',
                address: '10.99.0.1/24',
                listenPort: 51820,
                privateKey: '',
                publicKey: 'HUBPUB',
                mtu: 1420,
                extIface: 'eth0',
                publicEndpoint: 'vpn.example.com:51820',
                postUp: '',
                postDown: '',
              },
              peers: wgPeers,
            },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/wireguard') && method === 'PUT') {
        const nextPeers = (body?.config?.peers ?? []) as typeof wgPeers;
        wgPeers = nextPeers;
        return json({
          app: {
            app: 'wireguard',
            schemaVersion: 1,
            config: body.config,
            rev: 2,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/wireguard') && method === 'DELETE') {
        wgPeers = [];
        return json({ ok: true, deleted: true });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/port-forward') && method === 'GET') {
        return json({
          app: {
            app: 'port-forward',
            schemaVersion: 1,
            config: { forwards },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/port-forward') && method === 'PUT') {
        forwards = (body?.config?.forwards ?? []) as typeof forwards;
        return json({
          app: {
            app: 'port-forward',
            schemaVersion: 1,
            config: { forwards },
            rev: 2,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/caddy-site') && method === 'GET') {
        return json({
          app: {
            app: 'caddy-site',
            schemaVersion: 1,
            config: { sites },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/caddy-site') && method === 'PUT') {
        sites = (body?.config?.sites ?? []) as typeof sites;
        return json({
          app: {
            app: 'caddy-site',
            schemaVersion: 1,
            config: { sites },
            rev: 2,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/host-ops') && method === 'GET') {
        return json({
          app: {
            app: 'host-ops',
            schemaVersion: 1,
            config: { peers: hostOpsPeers },
            rev: 1,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/host-ops') && method === 'PUT') {
        hostOpsPeers = (body?.config?.peers ?? {}) as typeof hostOpsPeers;
        return json({
          app: {
            app: 'host-ops',
            schemaVersion: 1,
            config: { peers: hostOpsPeers },
            rev: 2,
            appliedRev: 1,
            updatedAt: NOW,
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/wireguard/peer_uninstall_script')) {
        const peerName = String(body?.params?.peer ?? 'unknown');
        return json({
          ok: true,
          peer: peerName,
          result: {
            cards: [
              {
                title: 'Peer 一键卸载脚本',
                value: `#!/usr/bin/env bash\n# peer: ${peerName}\nsystemctl stop wg-quick@khc0\nrm -f /etc/wireguard/khc0.conf\n`,
                copy: true,
              },
            ],
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/wireguard/uninstall')) {
        wgInstalled = false;
        return json({ ok: true });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/host-ops/onboard')) {
        return json({
          ok: true,
          data: {
            installCommand: 'sudo bash -c "install"',
            uninstallCommand: 'sudo bash -c "rm -f /etc/khc-host/original-shell"',
            uninstallScript: '#!/usr/bin/env bash\nrm -f /etc/khc-host/original-shell\n',
            publicKey: 'ssh-ed25519 HUB',
            hubWgIp: '10.99.0.1',
          },
        });
      }
      if (url.endsWith('/api/v1/nodes/hub-1/apps/host-ops/call')) {
        if (body?.params?.verb === 'fw.show') {
          return json({
            ok: true,
            data: {
              mode: fwLockout ? 'allowlist' : 'open',
              closePublicSsh: fwLockout,
              rules: [],
              autoRules: [],
              appPorts: [],
              protectedPorts: { ssh: [22], wg: [51820] },
            },
          });
        }
        return json({ ok: true, data: {} });
      }
      if (url.includes('/actions/') || url.endsWith('/apply') || url.endsWith('/plan')) {
        return json({ ok: true });
      }
      if (url.endsWith('/api/v1/bootstrap')) {
        ticketCounter += 1;
        return json({
          ticket: `bt_test_${ticketCounter}`,
          url: `https://panel.example.com/api/v1/bootstrap/bt_test_${ticketCounter}`,
          command: `curl -fsSL 'https://panel.example.com/api/v1/bootstrap/bt_test_${ticketCounter}' | sudo bash`,
          expiresAt: NOW + 900,
        });
      }
      if (url.includes('/api/v1/certificates')) {
        return json({ certificates: [] });
      }
      if (url.includes('/api/v1/catalog/apps')) {
        return json({ apps: [] });
      }
      return json({ ok: true });
    });

    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function renderRoute(path: string) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const history = createMemoryHistory({ initialEntries: [path] });
    const router = createAppRouter(qc, history);
    render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  async function findTableRow(label: string): Promise<HTMLTableRowElement> {
    const els = await screen.findAllByText(label);
    const row = els.map((el) => el.closest('tr')).find((tr): tr is HTMLTableRowElement => tr !== null);
    if (!row) throw new Error(`missing table row for ${label}`);
    return row;
  }

  it('删除 Peer 闭环：默认同时删除关联转发与已发布应用、清理 host-ops，并弹出对端一键卸载命令', async () => {
    await renderRoute('/hubs/hub-1/wireguard');
    const row = await findTableRow('hk-nat');
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除 Peer' }));

    const confirmDialog = await screen.findByRole('dialog');
    // 展示受影响的端口转发、已发布应用/站点、主机运维接入
    expect(await within(confirmDialog).findByText('关联端口转发（1 条）')).toBeTruthy();
    expect(within(confirmDialog).getByText(/hk-ssh · TCP :9000 → 10\.99\.0\.2:22/)).toBeTruthy();
    expect(within(confirmDialog).getByText('关联已发布应用 / 反代站点（1 个）')).toBeTruthy();
    expect(within(confirmDialog).getByText(/hk-web · hk\.example\.com/)).toBeTruthy();
    expect(within(confirmDialog).getByText('主机运维接入（host-ops）')).toBeTruthy();
    // 站点默认选中「同时删除（推荐）」
    expect(
      within(confirmDialog).getByRole('button', { name: '同时删除（推荐）' }).getAttribute('aria-pressed'),
    ).toBe('true');

    await userEvent.click(within(confirmDialog).getByRole('button', { name: '删除 Peer' }));

    // 弹出收尾卸载弹窗，含合并后的一键短命令
    const resultDialog = await screen.findByRole('dialog');
    expect(
      await within(resultDialog).findByText('Peer hk-nat 已删除：请在对端机器执行一键卸载'),
    ).toBeTruthy();
    expect(
      within(resultDialog).getByText(/删除 1 条端口转发、删除 1 个已发布应用\/站点、清理 1 条主机运维记录/),
    ).toBeTruthy();
    expect(
      within(resultDialog).getByText(/curl -fsSL 'https:\/\/panel\.example\.com\/api\/v1\/bootstrap\/bt_test_1' \| sudo bash/),
    ).toBeTruthy();
    expect(within(resultDialog).getByText(/已合并清理主机运维（khc-host）与 WireGuard/)).toBeTruthy();

    // 验证 Hub 侧数据均已同步清理，未受影响的本地规则保留
    expect(wgPeers.map((p) => p.name)).toEqual(['jp-nat']);
    expect(forwards.map((f) => f.name)).toEqual(['local-fwd']);
    expect(sites.map((s) => s.name)).toEqual(['local-web']);
    expect(Object.keys(hostOpsPeers)).toEqual([]);

    // 点击「重新生成短命令」签发新的独立票据
    await userEvent.click(within(resultDialog).getByRole('button', { name: '重新生成短命令' }));
    expect(
      await within(resultDialog).findByText(/bt_test_2/),
    ).toBeTruthy();

    // 关闭弹窗后页顶展示可重新打开的提醒条
    await userEvent.click(within(resultDialog).getByRole('button', { name: '关闭' }));
    expect(
      await screen.findByText('刚删除 Peer hk-nat：别忘了在对端机器执行一键卸载'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '查看卸载命令' }));
    expect(await screen.findByText('Peer hk-nat 已删除：请在对端机器执行一键卸载')).toBeTruthy();
  });

  it('删除 Peer 时切换站点处理为「仅停用」，保留站点配置并置为 disabled', async () => {
    await renderRoute('/hubs/hub-1/wireguard');
    const row = await findTableRow('hk-nat');
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除 Peer' }));

    const confirmDialog = await screen.findByRole('dialog');
    await within(confirmDialog).findByText('关联已发布应用 / 反代站点（1 个）');
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '仅停用' }));
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '删除 Peer' }));

    await screen.findByText('Peer hk-nat 已删除：请在对端机器执行一键卸载');
    expect(sites.find((s) => s.name === 'hk-web')?.enabled).toBe(false);
    expect(sites).toHaveLength(2);
  });

  it('卸载 WireGuard 前防火墙关闭公网 SSH 时直接拦截并禁止确认', async () => {
    fwLockout = true;
    await renderRoute('/hubs/hub-1/wireguard');
    await findTableRow('hk-nat');

    const headerMore = screen
      .getAllByRole('button', { name: '更多操作' })
      .find((btn) => btn.closest('tr') === null);
    await userEvent.click(headerMore!);
    await userEvent.click(await screen.findByRole('menuitem', { name: '卸载节点 WireGuard' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('已拦截：公网 SSH 当前处于关闭状态'),
    ).toBeTruthy();
    const confirmBtn = within(dialog).getByRole('button', { name: '确认卸载' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(within(dialog).getByRole('button', { name: '前往防火墙设置' })).toBeTruthy();
  });

  it('卸载 WireGuard 闭环（多 Peer）：清理关联资源并为各 Peer 展示独立一键卸载入口', async () => {
    await renderRoute('/hubs/hub-1/wireguard');
    await findTableRow('hk-nat');

    const headerMore = screen
      .getAllByRole('button', { name: '更多操作' })
      .find((btn) => btn.closest('tr') === null);
    await userEvent.click(headerMore!);
    await userEvent.click(await screen.findByRole('menuitem', { name: '卸载节点 WireGuard' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('受影响的 Peer（2 个）')).toBeTruthy();
    expect(within(dialog).getByText('关联端口转发（1 条）')).toBeTruthy();
    expect(within(dialog).getByText('关联已发布应用 / 反代站点（1 个）')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: '确认卸载' }));

    const resultDialog = await screen.findByRole('dialog');
    expect(
      await within(resultDialog).findByText('WireGuard 已卸载：请在各 Peer 机器执行一键卸载'),
    ).toBeTruthy();
    expect(within(resultDialog).getByText('hk-nat')).toBeTruthy();
    expect(within(resultDialog).getByText('jp-nat')).toBeTruthy();
    expect(within(resultDialog).getByText('含运维清理')).toBeTruthy();
    expect(within(resultDialog).getAllByRole('button', { name: '复制一键命令' })).toHaveLength(2);
    expect(forwards.map((f) => f.name)).toEqual(['local-fwd']);
    expect(sites.map((s) => s.name)).toEqual(['local-web']);
    expect(Object.keys(hostOpsPeers)).toEqual([]);
  });

  it('设置 → 组件卸载 WireGuard 同样走影响清单与 Peer 卸载命令闭环', async () => {
    await renderRoute('/hubs/hub-1/settings?tab=components');
    const row = await findTableRow('WireGuard');
    await userEvent.click(within(row).getByRole('button', { name: '卸载' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('受影响的 Peer（2 个）')).toBeTruthy();
    expect(within(dialog).getByText('关联端口转发（1 条）')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '确认卸载 WireGuard' }));

    const resultDialog = await screen.findByRole('dialog');
    expect(
      await within(resultDialog).findByText('WireGuard 已卸载：请在各 Peer 机器执行一键卸载'),
    ).toBeTruthy();
    expect(forwards.map((f) => f.name)).toEqual(['local-fwd']);
    expect(sites.map((s) => s.name)).toEqual(['local-web']);
  });

  it('应用页兜底：存在指向已删除 Peer 的残留站点时展示警告条并支持一键删除', async () => {
    wgPeers = wgPeers.filter((p) => p.name !== 'hk-nat');
    await renderRoute('/hubs/hub-1/sites');

    expect(
      await screen.findByText('有 1 个已发布应用/站点指向已删除的 Peer 或已卸载的 WireGuard'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '删除失效站点' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('删除 1 个失效应用/站点？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '确认删除站点' }));

    await waitFor(() => {
      expect(sites.map((s) => s.name)).toEqual(['local-web']);
    });
  });
});
