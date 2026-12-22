// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../../app/router';

const pickMock = vi.hoisted(() => vi.fn());

vi.mock('../../data/backup', async () => {
  const actual = await vi.importActual<typeof import('../../data/backup')>('../../data/backup');
  return { ...actual, pickBackupFile: pickMock };
});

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
  liveEndpoint: null,
  preferredRoute: 'direct',
  status: 'online',
  lastSeenAt: NOW,
  createdAt: 1,
  updatedAt: 2,
};

const backup = {
  format: 'khc-backup/v1',
  version: 1,
  exportedAt: NOW - 100,
  node: {
    id: 'tyo-1',
    name: 'tyo-1',
    endpoint: 'https://203.0.113.10:8880',
    tunnelEndpoint: null,
    liveEndpoint: null,
    preferredRoute: 'direct',
  },
  apps: [
    { app: 'wireguard', schemaVersion: 1, config: { peers: [] } },
    { app: 'caddy-site', schemaVersion: 1, config: { sites: [] } },
  ],
};

function backupFile() {
  const text = JSON.stringify(backup);
  return {
    name: 'backup.json',
    size: text.length,
    lastModified: 123,
    text: async () => text,
  } as File;
}

let requests: { url: string; init?: RequestInit }[] = [];
let currentNode: Record<string, unknown> = { ...node };
let certsMock: Array<Record<string, unknown>> = [];
let stateReachable = true;
let cleanupRemaining: { item: string; reason: string }[] = [];
let cfDnsDeleteResult: unknown = null;
/** 批次 Q：host-ops 适配器是否安装在节点上（决定删除节点清理项的默认值/可用性）。 */
let hostOpsAdapterInstalled = true;
let wgStatusMock: Record<string, unknown> = { installed: false, running: false };
let pfStatusMock: Record<string, unknown> = { installed: true, socatAvailable: true, running: false };
let appsListMock: Array<Record<string, unknown>> | null = null;
let holdOverviewPromise: Promise<Response> | null = null;
let overviewPublicIpMock: string | null = null;
let tunnelsMock: Array<Record<string, unknown>> = [];

const emptyOverview = {
  apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
  peers: { enabled: false, online: 0, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
  forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
  certs: { count: 0, soonestDaysLeft: null, expiring: [] },
  accessCert: { daysLeft: null, tlsState: 'none' },
  host: null,
  managedServices: [],
  failedUnits: null,
};

function mockApi() {
  requests = [];
  currentNode = { ...node };
  stateReachable = true;
  cleanupRemaining = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url.startsWith('/api/v1/nodes/geoip')) {
        const ip = new URL(url, 'https://panel.local').searchParams.get('ip') ?? '203.0.113.10';
        const location = ip === '161.118.228.99' ? '新加坡' : '日本 · 东京';
        return json({ ip, location });
      }
      if (url === '/api/v1/nodes') return json({ nodes: [currentNode] });
      if (url === '/api/v1/nodes/tyo-1' && init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        currentNode = { ...currentNode, ...patch };
        return json({ node: currentNode });
      }
      if (url === '/api/v1/nodes/tyo-1') return json({ node: currentNode });
      if (url === '/api/v1/certs') return json({ certificates: certsMock });
      if (/^\/api\/v1\/certs\/[^/]+\/bind$/.test(url) && init?.method === 'POST') {
        return json({
          ok: true,
          nodeId: 'tyo-1',
          certPath: '/etc/khc-agent/tls/fullchain.pem',
          keyPath: '/etc/khc-agent/tls/key.pem',
          notAfter: NOW + 80 * 86400,
          reloaded: true,
          restartRequired: false,
          message: null,
        });
      }
      if (url === '/api/v1/agent/releases') {
        return json({
          releases: [{ version: '0.9.0', url: 'https://example.com/agent.tgz', sha256: 'a'.repeat(64) }],
        });
      }
      if (url === '/api/v1/nodes/tyo-1/agent/install-command' && init?.method === 'POST') {
        return json({ command: 'curl ... && sudo ./install.sh --tls-bootstrap-url ...', mode: 'system' });
      }
      if (url === '/api/v1/tunnels') return json({ tunnels: tunnelsMock });
      if (url === '/api/v1/cf-dns/zones') {
        return json({
          zones: [{ id: 'z1', name: 'example.com', accountId: 'acc-1', accountName: '主账号' }],
        });
      }
      if (url.startsWith('/api/v1/cf-dns/records')) {
        return json({
          zoneId: 'z1',
          zoneName: 'example.com',
          records: [
            {
              id: 'rec-1',
              type: 'A',
              name: 'agent.example.com',
              content: '203.0.113.10',
              proxied: false,
              comment: null,
              managed: false,
            },
          ],
        });
      }
      if (url === '/api/v1/cf-dns/records/tyo-1') {
        if (cfDnsDeleteResult instanceof Response) return cfDnsDeleteResult;
        return json(cfDnsDeleteResult ?? { deleted: true, errors: [] });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/host-ops/call') {
        return json({
          ok: true,
          data: { cleaned: ['wg-conf', 'caddy-khcd'], remaining: cleanupRemaining },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/overview') {
        if (holdOverviewPromise) {
          return await holdOverviewPromise;
        }
        if (!stateReachable) {
          return json({
            node: currentNode,
            reachable: false,
            route: null,
            via: null,
            error: 'timeout',
            state: null,
            overview: { ...emptyOverview, publicIp: overviewPublicIpMock },
          });
        }
        return json({
          node: currentNode,
          reachable: true,
          route: 'direct',
          via: 'fetch',
          error: null,
          state: {
            host: { hostname: 'tyo-1' },
            agent: { version: '0.9.0', serverTime: NOW },
            adapters: [
              { name: 'caddy-site', version: '1.0.0', status: { installed: true, running: true } },
              { name: 'wireguard', version: '1.0.0', status: wgStatusMock },
              {
                name: 'port-forward',
                version: '1.0.0',
                status: pfStatusMock,
              },
            ],
            ports: [],
          },
          overview: { ...emptyOverview, publicIp: overviewPublicIpMock },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({
          apps: appsListMock ?? [
            { app: 'wireguard', schemaVersion: 1, config: {}, rev: 1, appliedRev: 1, updatedAt: NOW },
            { app: 'caddy-site', schemaVersion: 1, config: {}, rev: 1, appliedRev: 1, updatedAt: NOW },
          ],
          adapters: [
            ...(hostOpsAdapterInstalled ? [{ name: 'host-ops', version: '1.0.0', api: 1 }] : []),
            { name: 'caddy-site', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'wireguard', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'port-forward', version: '1.0.0', api: 1, capabilities: { pkgInstall: true } },
            { name: 'app-catalog', version: '1.0.0', api: 1 },
            { name: 'node-exporter', version: '1.8.2', api: 1 },
          ],
          adaptersError: null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard/uninstall' && init?.method === 'POST') {
        return json({ ok: true, taskId: 't-wg-uninst' });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/port-forward/uninstall' && init?.method === 'POST') {
        return json({ ok: true, taskId: 't-pf-uninst' });
      }
      if (
        url === '/api/v1/nodes/tyo-1/tasks/t-wg-uninst' ||
        url === '/api/v1/nodes/tyo-1/tasks/t-pf-uninst'
      ) {
        return json({
          task: {
            id: url.endsWith('/t-pf-uninst') ? 't-pf-uninst' : 't-wg-uninst',
            action: url.endsWith('/t-pf-uninst') ? 'port-forward.uninstall' : 'wireguard.uninstall',
            state: 'done',
            progress: 100,
            logs: [],
            result: { cards: [] },
            error: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        });
      }
      if (url === '/api/v1/nodes/tyo-1/export') return json(backup);
      if (url === '/api/v1/nodes/tyo-1/import') {
        return json({
          ok: true,
          nodeId: 'tyo-1',
          apps: [
            { app: 'wireguard', rev: 3, schemaVersion: 1 },
            { app: 'caddy-site', rev: 4, schemaVersion: 1 },
          ],
        });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  pickMock.mockReset();
  pickMock.mockResolvedValue(null);
  cfDnsDeleteResult = null;
  certsMock = [];
  hostOpsAdapterInstalled = true;
  wgStatusMock = { installed: false, running: false };
  pfStatusMock = { installed: true, socatAvailable: true, running: false };
  appsListMock = null;
  holdOverviewPromise = null;
  overviewPublicIpMock = null;
  tunnelsMock = [];
  URL.createObjectURL = vi.fn(() => 'blob:backup');
  URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
  mockApi();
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
}

async function openBackupSegment() {
  await userEvent.click(await screen.findByRole('button', { name: '备份与恢复' }));
}

async function openImportDrawer() {
  await userEvent.click(await screen.findByRole('button', { name: '导入备份…' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
}

describe('设置四分区（ui-redesign T4 + U3）', () => {
  it('默认 Agent 与接入分区；证书摘要卡已移除', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByRole('heading', { name: '设置' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: '安装 Agent' })).toBeTruthy();
    // 观测入口由节点域名自动推导，设置页不再要求手填 liveEndpoint。
    expect(screen.queryByText('实时观测')).toBeNull();
    expect(screen.queryByText('SSL 证书与 HTTPS 配置')).toBeNull();
  });

  it('组件分段与 ?tab=components：内置与扩展组件共用标准表格，屏蔽内部 app-catalog 并支持安装入口', async () => {
    await renderRoute('/hubs/tyo-1/settings?tab=components');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    const tables = await screen.findAllByRole('table');
    expect(tables.length).toBeGreaterThanOrEqual(2);
    const builtinTable = tables[0]!;
    expect(within(builtinTable).getByText('Caddy')).toBeTruthy();
    expect(within(builtinTable).getByText('WireGuard')).toBeTruthy();
    expect(within(builtinTable).getByText('端口转发（socat）')).toBeTruthy();
    expect(within(builtinTable).getAllByText('反代站点与自动 HTTPS').length).toBeGreaterThan(0);
    expect(within(builtinTable).getByRole('button', { name: '安装' })).toBeTruthy();
    expect(within(builtinTable).getByRole('button', { name: '进入应用' })).toBeTruthy();
    expect(screen.getByText('扩展组件')).toBeTruthy();
    expect((await screen.findAllByText('node-exporter')).length).toBeGreaterThan(0);
    expect(screen.queryByText('app-catalog')).toBeNull();
  });

  it('节点配置抽屉：存量 IP 节点默认 IP 直连，域名模式选记录后同步 domain，且 Agent 卡无 WireGuard 时不显示未上报', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('节点配置')).toBeTruthy();
    expect(screen.getByText('接入方式')).toBeTruthy();
    expect(await screen.findByText('Caddy 网关（未安装 WireGuard）')).toBeTruthy();
    expect(screen.queryByText('未上报')).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');
    // 存量 endpoint 是裸 IP → 表单归到「IP 直连」，展示自动生成地址。
    expect((within(dialog).getByLabelText('主机 / IP') as HTMLInputElement).value).toBe(
      '203.0.113.10',
    );
    expect(
      (within(dialog).getByLabelText('Agent 接入地址（自动生成）') as HTMLInputElement).value,
    ).toBe('http://203.0.113.10:8880');

    await userEvent.click(within(dialog).getByRole('button', { name: '域名（HTTPS）' }));
    await userEvent.click(await within(dialog).findByLabelText('Zone'));
    await userEvent.click(await screen.findByRole('option', { name: /example\.com/ }));
    await userEvent.click(await within(dialog).findByLabelText('已有解析记录'));
    await userEvent.click(await screen.findByRole('option', { name: /agent\.example\.com/ }));
    expect((within(dialog).getByLabelText('当前域名') as HTMLInputElement).value).toBe(
      'agent.example.com',
    );
    expect(within(dialog).getByLabelText('Agent 监听端口').getAttribute('data-value')).toBe('2053');
    expect(
      (within(dialog).getByLabelText('Agent 接入地址（自动生成）') as HTMLInputElement).value,
    ).toBe('https://agent.example.com:2053');

    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => {
      const patch = requests.find(
        (item) => item.url === '/api/v1/nodes/tyo-1' && item.init?.method === 'PATCH',
      );
      expect(patch).toBeTruthy();
      expect(JSON.parse(String(patch?.init?.body))).toMatchObject({
        accessMode: 'domain',
        endpoint: 'https://agent.example.com:2053',
        domain: 'agent.example.com',
      });
    });
    expect(await screen.findByText('节点配置已保存')).toBeTruthy();
  });

  it('备份分区展示导出说明与入口；导出触发 GET 并显示下载文件名', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    await openBackupSegment();
    const helpBtn = await screen.findByRole('button', { name: '备份与恢复说明' });
    expect(screen.queryByText(/不含节点 token、证书私钥或 DNS 凭据/)).toBeNull();
    await userEvent.click(helpBtn);
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('备份范围');
    expect(tip.textContent).toContain('不含节点 token、证书私钥或 DNS 凭据');
    expect(screen.getByRole('button', { name: '导出备份' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '导入备份…' })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '导出备份' }));
    await waitFor(() => {
      expect(document.body.textContent).toContain('khc-backup-tyo-1-');
    });
    expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/export')).toBe(true);
  });

  it('导入抽屉三步：选择文件 → 预览 → 确认，结果在抽屉内展示', async () => {
    pickMock.mockResolvedValue(backupFile());
    await renderRoute('/hubs/tyo-1/settings');
    await openBackupSegment();
    await openImportDrawer();

    expect(await screen.findByText('尚未选择备份文件')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '选择备份文件' }));

    expect(await screen.findByText('来源节点')).toBeTruthy();
    expect((await screen.findAllByText('wireguard')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('覆盖').length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '导入备份' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('确认导入备份？')).toBeTruthy();
    expect(confirmDialog.textContent).toContain('将覆盖 2 个应用的配置，不会自动生效');
    const confirmBtn = within(confirmDialog).getByRole('button', { name: '确认导入' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    await userEvent.type(within(confirmDialog).getByPlaceholderText('tyo-1'), 'tyo-1');
    expect(confirmBtn.disabled).toBe(false);
    await userEvent.click(confirmBtn);

    expect((await screen.findAllByText('配置已导入，需逐项应用')).length).toBeGreaterThan(0);
    expect(await screen.findByText('新 rev')).toBeTruthy();
    const post = requests.find(
      (item) => item.url === '/api/v1/nodes/tyo-1/import' && item.init?.method === 'POST',
    );
    expect(post).toBeTruthy();
    expect(JSON.parse(String(post?.init?.body))).toMatchObject({ format: 'khc-backup/v1' });

    await userEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(await waitFor(() => screen.queryByRole('dialog'))).toBeNull();
  });

  it('重复导入同一文件时在确认步骤提示', async () => {
    pickMock.mockResolvedValue(backupFile());
    await renderRoute('/hubs/tyo-1/settings');
    await openBackupSegment();
    await openImportDrawer();

    await userEvent.click(await screen.findByRole('button', { name: '选择备份文件' }));
    await userEvent.click(screen.getByRole('button', { name: '导入备份' }));
    const firstDialog = await screen.findByRole('dialog');
    await userEvent.type(within(firstDialog).getByPlaceholderText('tyo-1'), 'tyo-1');
    await userEvent.click(within(firstDialog).getByRole('button', { name: '确认导入' }));
    expect((await screen.findAllByText('配置已导入，需逐项应用')).length).toBeGreaterThan(0);
    await userEvent.click(await screen.findByRole('button', { name: '完成' }));

    await openImportDrawer();
    await userEvent.click(await screen.findByRole('button', { name: '选择备份文件' }));
    expect(await screen.findByText('该备份刚刚已导入')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '导入备份' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('重复导入');
  });

  it('非法 JSON 显示文件错误', async () => {
    pickMock.mockResolvedValue({
      name: 'bad.json',
      size: 5,
      lastModified: 1,
      text: async () => '{bad',
    } as File);
    await renderRoute('/hubs/tyo-1/settings');
    await openBackupSegment();
    await openImportDrawer();
    await userEvent.click(await screen.findByRole('button', { name: '选择备份文件' }));
    expect(await screen.findByText('文件不是合法 JSON')).toBeTruthy();
  });

  it('设置收敛为三分区：移除节点模式 Tab 与到期日期卡，节点模式并入默认页', async () => {
    stateReachable = false;
    await renderRoute('/hubs/tyo-1/settings');

    expect(await screen.findByRole('heading', { name: '设置' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Agent 与接入' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '组件' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '备份与恢复' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '节点模式' })).toBeNull();
    expect(screen.queryByText('到期日期')).toBeNull();
    expect(await screen.findByText('节点模式')).toBeTruthy();
  });

  it('?tab=mode 向后兼容并入 Agent 与接入，展示节点模式卡与安装入口', async () => {
    await renderRoute('/hubs/tyo-1/settings?tab=mode');
    expect(await screen.findByText('节点模式')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '安装 Agent' })).toBeTruthy();
  });

  it('AccessCard：在线仅更换控制通道证书直接 bind 热重载并关闭抽屉', async () => {
    certsMock = [
      {
        id: 'cert-1',
        name: 'cert-old',
        domains: ['*.example.com'],
        issuer: 'acme',
        notAfter: NOW + 30 * 86400,
        sourceNodeId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'cert-2',
        name: 'cert-new',
        domains: ['agent.example.com'],
        issuer: 'acme',
        notAfter: NOW + 80 * 86400,
        sourceNodeId: null,
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    mockApi();
    currentNode = {
      ...node,
      accessMode: 'domain',
      domain: 'agent.example.com',
      endpoint: 'https://agent.example.com:2053',
      tlsCertId: 'cert-1',
    };
    stateReachable = true;

    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText(/cert-old/)).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByLabelText('控制通道证书'));
    await userEvent.click(await screen.findByRole('option', { name: /cert-new/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(
        requests.some(
          (item) => item.url === '/api/v1/certs/cert-2/bind' && item.init?.method === 'POST',
        ),
      ).toBe(true);
    });
    expect(await screen.findByText('已更换证书并热重载节点 TLS')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('AccessCard：离线更换证书停留在抽屉并展示重装面板', async () => {
    certsMock = [
      {
        id: 'cert-1',
        name: 'cert-old',
        domains: ['*.example.com'],
        issuer: 'acme',
        notAfter: NOW + 30 * 86400,
        sourceNodeId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'cert-2',
        name: 'cert-new',
        domains: ['agent.example.com'],
        issuer: 'acme',
        notAfter: NOW + 80 * 86400,
        sourceNodeId: null,
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    mockApi();
    currentNode = {
      ...node,
      accessMode: 'domain',
      domain: 'agent.example.com',
      endpoint: 'https://agent.example.com:2053',
      tlsCertId: 'cert-2',
    };
    stateReachable = false;

    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const offlineDialog = await screen.findByRole('dialog');
    await userEvent.click(await within(offlineDialog).findByLabelText('控制通道证书'));
    await userEvent.click(await screen.findByRole('option', { name: /cert-old/ }));
    await userEvent.click(within(offlineDialog).getByRole('button', { name: '保存' }));
    expect(await within(offlineDialog).findByText(/接入参数或证书已变更/)).toBeTruthy();
    expect(await within(offlineDialog).findByRole('button', { name: '我已完成安装' })).toBeTruthy();
    expect(requests.some((item) => item.url.includes('/bind'))).toBe(false);
  });

  it('内置组件：WireGuard 已存在接口配置时支持 L2 一键确认卸载并自动删面板配置', async () => {
    wgStatusMock = { installed: true, running: false, interface: 'khc0' };
    await renderRoute('/hubs/tyo-1/settings?tab=components');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    const builtinTable = (await screen.findAllByRole('table'))[0]!;
    const wgRow = within(builtinTable).getByText('WireGuard').closest('tr');
    if (!wgRow) throw new Error('missing WireGuard row');
    await userEvent.click(within(wgRow).getByRole('button', { name: '卸载' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('卸载 WireGuard？')).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    const confirmBtn = within(dialog).getByRole('button', {
      name: '确认卸载 WireGuard',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      const req = requests.find(
        (item) =>
          item.url === '/api/v1/nodes/tyo-1/apps/wireguard/uninstall' && item.init?.method === 'POST',
      );
      expect(req).toBeTruthy();
      expect(JSON.parse(String(req?.init?.body))).toEqual({
        params: { purge: true, purgePackages: true },
      });
      expect(
        requests.some(
          (item) => item.url === '/api/v1/nodes/tyo-1/apps/wireguard' && item.init?.method === 'DELETE',
        ),
      ).toBe(true);
    });
    expect(await screen.findByText('WireGuard 已卸载')).toBeTruthy();
  });

  it('内置组件：端口转发（socat）按真实安装态互斥显示「安装 / 卸载」，并支持 L2 一键卸载', async () => {
    pfStatusMock = { installed: false, socatAvailable: true, running: false, rules: [] };
    appsListMock = [
      { app: 'port-forward', schemaVersion: 1, config: { forwards: [] }, rev: 1, appliedRev: 1, updatedAt: NOW },
    ];
    await renderRoute('/hubs/tyo-1/settings?tab=components');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    const builtinTable = (await screen.findAllByRole('table'))[0]!;
    const pfRow = within(builtinTable).getByText('端口转发（socat）').closest('tr');
    if (!pfRow) throw new Error('missing port-forward row');

    // socat 已安装时应标「已安装」且仅出现「卸载」，不再同时显示「安装」
    expect(within(pfRow).getByText('已安装')).toBeTruthy();
    expect(within(pfRow).queryByRole('button', { name: '安装' })).toBeNull();
    await userEvent.click(within(pfRow).getByRole('button', { name: '卸载' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('卸载端口转发（socat）？')).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    const confirmBtn = within(dialog).getByRole('button', {
      name: '确认卸载端口转发',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      const req = requests.find(
        (item) =>
          item.url === '/api/v1/nodes/tyo-1/apps/port-forward/uninstall' && item.init?.method === 'POST',
      );
      expect(req).toBeTruthy();
      expect(JSON.parse(String(req?.init?.body))).toEqual({
        params: { purge: true, purgePackages: true },
      });
      expect(
        requests.some(
          (item) => item.url === '/api/v1/nodes/tyo-1/apps/port-forward' && item.init?.method === 'DELETE',
        ),
      ).toBe(true);
    });
    expect(await screen.findByText('端口转发（socat） 已卸载')).toBeTruthy();
  });

  it('内置组件：socat 未安装即使 D1 曾留存 port-forward 记录，也仅显示「安装」而不显示「卸载」', async () => {
    pfStatusMock = { installed: false, socatAvailable: false, running: false, rules: [] };
    appsListMock = [
      { app: 'port-forward', schemaVersion: 1, config: { forwards: [] }, rev: 1, appliedRev: 1, updatedAt: NOW },
    ];
    await renderRoute('/hubs/tyo-1/settings?tab=components');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    const builtinTable = (await screen.findAllByRole('table'))[0]!;
    const pfRow = within(builtinTable).getByText('端口转发（socat）').closest('tr');
    if (!pfRow) throw new Error('missing port-forward row');
    expect(within(pfRow).getByText('未安装')).toBeTruthy();
    expect(within(pfRow).getByRole('button', { name: '安装' })).toBeTruthy();
    expect(within(pfRow).queryByRole('button', { name: '卸载' })).toBeNull();
  });

  it('AccessCard：单域名证书名称与域名相同时去重，ComponentsCard 在 overview 加载中显示 Table 骨架态', async () => {
    certsMock = [
      {
        id: 'cert-dup',
        name: '*.example.com',
        domains: ['*.example.com'],
        issuer: 'acme',
        notAfter: NOW + 60 * 86400,
        sourceNodeId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    mockApi();
    currentNode = {
      ...node,
      accessMode: 'domain',
      domain: 'agent.example.com',
      endpoint: 'https://agent.example.com:2053',
      tlsCertId: 'cert-dup',
    };

    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('*.example.com')).toBeTruthy();
    expect(document.body.textContent).not.toContain('*.example.com (*.example.com)');

    let resolveOverview: (value: Response) => void = () => {};
    holdOverviewPromise = new Promise<Response>((resolve) => {
      resolveOverview = resolve;
    });

    cleanup();
    await renderRoute('/hubs/tyo-1/settings?tab=components');
    expect(await screen.findByText('内置组件')).toBeTruthy();
    expect(document.querySelectorAll('.ui-skeleton').length).toBeGreaterThan(0);
    holdOverviewPromise = null;
    resolveOverview(json({ node: currentNode, reachable: false, error: 'offline', state: null, overview: emptyOverview }));
  });

  it('AccessCard：修改主机位置与到期日期直接落库并回显，不触发重装 Agent', async () => {
    mockApi();
    currentNode = {
      ...node,
      accessMode: 'ip',
      endpoint: 'http://203.0.113.10:8880',
      allowInsecure: true,
    };
    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');

    await userEvent.click(within(dialog).getByRole('button', { name: '按 IP 识别' }));
    await waitFor(() => {
      expect((within(dialog).getByLabelText('主机位置') as HTMLInputElement).value).toBe('日本 · 东京');
    });

    const expiryInput = within(dialog).getByLabelText('到期日期');
    fireEvent.change(expiryInput, { target: { value: '2027-06-30' } });

    await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      const patchReq = requests.find(
        (item) => item.url === '/api/v1/nodes/tyo-1' && item.init?.method === 'PATCH',
      );
      expect(patchReq).toBeTruthy();
      expect(JSON.parse(String(patchReq?.init?.body))).toMatchObject({
        location: '日本 · 东京',
        expiresAt: '2027-06-30',
      });
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('日本 · 东京')).toBeTruthy();
    expect(screen.getByText('2027-06-30')).toBeTruthy();
  });

  it('AccessCard：Tunnel 节点已有 /overview 探测公网 IP 时允许点击「按 IP 识别」', async () => {
    mockApi();
    tunnelsMock = [
      {
        id: 'tun-1',
        name: 'aws-sg',
        hostname: 'aws.khc66.top',
        originPort: 8880,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    overviewPublicIpMock = '161.118.228.99';
    currentNode = {
      ...node,
      accessMode: 'tunnel',
      tunnelId: 'tun-1',
      endpoint: 'https://aws.khc66.top',
      tunnelEndpoint: 'https://aws.khc66.top',
    };

    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');

    const detectBtn = within(dialog).getByRole('button', { name: '按 IP 识别' }) as HTMLButtonElement;
    expect(detectBtn.disabled).toBe(false);
    await userEvent.click(detectBtn);

    await waitFor(() => {
      expect(requests.some((item) => item.url === '/api/v1/nodes/geoip?ip=161.118.228.99')).toBe(
        true,
      );
      expect((within(dialog).getByLabelText('主机位置') as HTMLInputElement).value).toBe('新加坡');
    });
  });
});
