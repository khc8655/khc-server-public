// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { hubOverviewQueryOptions } from '../../data/queries';
import { normalizeCaddySite } from '../../data/sites';
import type { InstalledApp } from '../../data/manifestApps';
import { ToastContextProvider } from '../../ui';
import { InstalledAppDrawer, __resetRunningLifecycleTasks } from './InstalledAppDrawer';
import { InstalledAppsCard } from './InstalledAppsCard';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type Call = { url: string; body?: { params?: Record<string, unknown> } };

function makeOverviewResponse(catalogStatus: Record<string, unknown>, agentVersion = '0.8.0') {
  return {
    node: {
      id: 'hub-1',
      name: 'hub-1',
      endpoint: 'https://hub1.example.com:2053',
      tunnelEndpoint: null,
      liveEndpoint: null,
      domain: 'hub1.example.com',
      accessMode: 'domain',
      tunnelId: null,
      allowInsecure: false,
      preferredRoute: 'direct',
      status: 'online',
      lastSeenAt: 1_700_000_000,
      createdAt: 1,
      updatedAt: 2,
    },
    reachable: true,
    route: 'direct',
    via: 'fetch',
    error: null,
    state: {
      host: {
        hostname: 'hub-1',
        os: 'Ubuntu',
        kernel: '6.8',
        uptime: 100,
        load: [0, 0, 0],
        disk: { total: 100, used: 10, free: 90, percent: 10 },
        mem: { total: 1000, available: 800, used: 200, percent: 20 },
      },
      adapters: [{ name: 'app-catalog', version: '1.0.0', appliedRev: null, status: catalogStatus }],
      ports: [],
      agent: {
        version: agentVersion,
        serverTime: 1_700_000_000,
        capabilities: {
          appManifest: {
            schemas: [1, 2],
            features: ['schema2', 'upgrade', 'units', 'health.http', 'hookEnv'],
          },
        },
      },
    },
    overview: {
      apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
      peers: {
        enabled: false,
        online: 0,
        total: 0,
        offline: [],
        interfaceName: null,
        listenPort: null,
        items: [],
      },
      forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
      certs: { count: 0, soonestDaysLeft: null, expiring: [] },
      accessCert: { daysLeft: null, tlsState: 'none' },
      host: null,
      managedServices: [],
      failedUnits: null,
    },
  };
}

let lastQueryClient: QueryClient | null = null;

function renderWithRouter(ui: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastQueryClient = queryClient;
  const rootRoute = createRootRoute({
    component: () => <ToastContextProvider value={{ show: vi.fn() }}>{ui}</ToastContextProvider>,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function Harness() {
  const overview = useQuery(hubOverviewQueryOptions('hub-1'));
  return (
    <InstalledAppsCard
      hubId="hub-1"
      state={overview.data?.state ?? null}
      stateLoading={overview.isLoading}
      pollIntervalMs={5}
    />
  );
}

const upgradeManifest = {
  id: 'demo-up',
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  manifest: {
    schema: 2,
    name: 'demo-up',
    version: '2.0.0',
    runtime: { mode: 'create', user: 'khc-app-up', linger: true },
    params: [
      { key: 'web_port', type: 'integer', label: '端口', default: 3430, min: 1024, max: 65535 },
      { key: 'api_key', type: 'string', label: '访问密钥', secret: true, default: '' },
      { key: 'verbose', type: 'boolean', label: '详细日志', default: false },
      { key: 'link', type: 'string', label: '访问地址', derive: 'endpoint:web.publicUrl' },
    ],
    endpoints: [
      { id: 'web', label: 'Web', protocol: 'http', portParam: 'web_port', bind: 'loopback', publish: 'none' },
    ],
    scripts: { install: '#!/bin/sh\n', upgrade: '#!/bin/sh\n', uninstall: '#!/bin/sh\n' },
    sha256: { install: '0'.repeat(64), upgrade: '1'.repeat(64), uninstall: '2'.repeat(64) },
    writes: [],
    units: [{ name: 'demo-up.service', scope: 'user' }],
  },
};

const upInstalled = {
  'demo-up/demo-up': {
    manifestId: 'demo-up',
    instance: 'demo-up',
    version: '1.0.0',
    schema: 2,
    source: 'manifest',
    mode: 'create',
    user: 'khc-app-up',
    units: [{ name: 'demo-up.service', scope: 'user', active: true, state: 'active' }],
    lastHealth: { ok: true },
  },
};

function stubUpgradeNode(opts: {
  installedDetail?: Record<string, unknown>;
  manifests?: unknown[];
  agentVersion?: string;
  upgradeTaskError?: Record<string, unknown>;
  upgradeHttpError?: Record<string, unknown>;
  uninstallHttpError?: Record<string, unknown>;
  calls: Call[];
}) {
  let upgradeCount = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Call['body']) : undefined;
      opts.calls.push({ url, body });
      if (url === '/api/v1/app-manifests') {
        return json({ appManifests: opts.manifests ?? [upgradeManifest] });
      }
      if (url.includes('/overview')) {
        return json(
          makeOverviewResponse({ installedDetail: opts.installedDetail ?? upInstalled }, opts.agentVersion),
        );
      }
      if (url.endsWith('/manifest_upgrade') && opts.upgradeHttpError && upgradeCount === 0) {
        upgradeCount += 1;
        return json({ error: opts.upgradeHttpError }, 400);
      }
      if (url.endsWith('/manifest_upgrade')) {
        upgradeCount += 1;
        return json({ ok: true, taskId: `task-up-${upgradeCount}` });
      }
      if (url.includes('/tasks/task-up-')) {
        const failing = opts.upgradeTaskError && url.endsWith('task-up-1');
        return json({
          task: {
            id: url.split('/').pop(),
            state: failing ? 'error' : 'done',
            progress: 100,
            logs: [],
            result: {},
            error: failing ? opts.upgradeTaskError : null,
          },
        });
      }
      if (url.endsWith('/manifest_uninstall') && opts.uninstallHttpError) {
        return json({ error: opts.uninstallHttpError }, 400);
      }
      if (url.endsWith('/recipe_uninstall') || url.endsWith('/manifest_uninstall')) {
        return json({ ok: true, taskId: 'task-un-1' });
      }
      if (url.includes('/tasks/task-un-1')) {
        return json({ task: { id: 'task-un-1', state: 'done', progress: 100, logs: [], result: {}, error: null } });
      }
      return json({});
    }),
  );
}

async function openDrawerAndUpgrade() {
  expect((await screen.findAllByText('demo-up')).length).toBeGreaterThanOrEqual(1);
  await userEvent.click(screen.getByRole('button', { name: '详情' }));
  const drawer = await screen.findByRole('dialog');
  await userEvent.click(within(drawer).getByRole('button', { name: '更新 / 重装' }));
  return drawer;
}

const demoUpEntry: InstalledApp = {
  manifestId: 'demo-up',
  instance: 'demo-up',
  version: '1.0.0',
  schema: 2,
  source: 'manifest' as const,
  mode: 'create' as const,
  user: 'khc-app-up',
  endpoints: [],
  units: [{ name: 'demo-up.service', scope: 'user' as const, active: true, state: 'active' }],
  lastHealth: { ok: true },
};

const upgradeCallsOf = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/manifest_upgrade'));

describe('已装应用抽屉：升级沿用安装参数、单元状态与 v1 条目（V4.1）', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    __resetRunningLifecycleTasks();
  });

  it('升级不展开参数 → values 为空对象；Agent < 0.8.1 时提示不会记住安装参数', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();

    expect(within(drawer).getByText(/节点 Agent < 0\.8\.1 时不会记住安装参数/)).toBeTruthy();
    expect(within(drawer).queryByLabelText('端口')).toBeNull();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(1));
    const params = upgradeCallsOf(calls)[0]!.body!.params!;
    expect(params).toEqual({ manifestId: 'demo-up', values: {} });
    expect(params).not.toHaveProperty('instance');
  });

  it('Agent ≥ 0.8.1 时不显示旧 Agent 提示', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls, agentVersion: '0.8.1' });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    expect(within(drawer).queryByText(/不会记住安装参数/)).toBeNull();
    expect(within(drawer).getByRole('button', { name: '修改参数（可选）' })).toBeTruthy();
  });

  it('展开后只改端口与密钥 → values 只含这两个键；boolean 保持原值不出现；密钥不进缓存键与 localStorage', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();

    await userEvent.click(within(drawer).getByRole('button', { name: '修改参数（可选）' }));
    const secret = within(drawer).getByLabelText('访问密钥') as HTMLInputElement;
    expect(secret.type).toBe('password');
    expect(secret.placeholder).toBe('留空保持原值');
    const verbose = within(drawer).getByLabelText('详细日志') as HTMLSelectElement;
    expect(verbose.value).toBe('');
    expect(within(drawer).getByLabelText('访问地址')).toBeTruthy();
    expect(within(drawer).getByText('安装时自动推导，升级不会重新推导')).toBeTruthy();

    await userEvent.type(within(drawer).getByLabelText('端口'), '9000');
    await userEvent.type(secret, 'UP-SECRET-777');

    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(1));
    expect(upgradeCallsOf(calls)[0]!.body!.params).toEqual({
      manifestId: 'demo-up',
      values: { web_port: 9000, api_key: 'UP-SECRET-777' },
    });
    expect(
      JSON.stringify(lastQueryClient!.getQueryCache().getAll().map((q) => q.queryKey)),
    ).not.toContain('UP-SECRET-777');
    expect(JSON.stringify({ ...window.localStorage })).not.toContain('UP-SECRET-777');
  });

  it('boolean 三态：选「是」才提交；整数越界只对已填写的键报错且不发请求', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '修改参数（可选）' }));

    await userEvent.type(within(drawer).getByLabelText('端口'), '80');
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    expect(await within(drawer).findByText(/端口.*1024/)).toBeTruthy();
    expect(upgradeCallsOf(calls)).toHaveLength(0);
    expect(within(drawer).queryByText('请填写访问密钥')).toBeNull();

    await userEvent.clear(within(drawer).getByLabelText('端口'));
    await userEvent.selectOptions(within(drawer).getByLabelText('详细日志'), '是');
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(1));
    expect(upgradeCallsOf(calls)[0]!.body!.params!.values).toEqual({ verbose: true });
  });

  it('任务失败带 details.field → 自动展开折叠区、字段显示错误、按钮变为「补填后重试升级」，补填后重试带该键', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      upgradeTaskError: { code: 'internal_error', message: '缺少参数 link', details: { field: 'link' } },
    });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));

    expect(await within(drawer).findByRole('button', { name: '补填后重试升级' })).toBeTruthy();
    const linkInput = within(drawer).getByLabelText('访问地址') as HTMLInputElement;
    expect(within(drawer).getAllByText('缺少参数 link').length).toBeGreaterThanOrEqual(1);

    await userEvent.type(linkInput, 'https://app.example.com');
    await userEvent.click(within(drawer).getByRole('button', { name: '补填后重试升级' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(2));
    expect(upgradeCallsOf(calls)[1]!.body!.params!.values).toEqual({ link: 'https://app.example.com' });
  });

  it('details.field 不在新版本清单参数里 → 不展开折叠区，只显示错误原文', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      upgradeTaskError: {
        code: 'internal_error',
        message: '缺少参数 removed_param',
        details: { field: 'removed_param' },
      },
    });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(1));
    expect(await within(drawer).findByText(/缺少参数 removed_param/)).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: '补填后重试升级' })).toBeNull();
    expect(within(drawer).queryByLabelText('访问地址')).toBeNull();
  });

  it('只认 details.field：没有 details 时即使 message 含「缺少参数」也不展开', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      upgradeTaskError: { code: 'internal_error', message: '缺少参数 link' },
    });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(1));
    expect(await within(drawer).findByText(/缺少参数 link/)).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: '补填后重试升级' })).toBeNull();
  });

  it('v1 清单（D1 schema 1）+ 记录 schema 2：徽标 v1、卸载发 recipe_uninstall、无启停与升级按钮', async () => {
    const v1Manifest = {
      id: 'demo-v1',
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      manifest: {
        name: 'demo-v1',
        version: '0.1.0',
        runtime: { mode: 'create', user: 'khc-app-demo', linger: true },
        params: [{ key: 'web_port', type: 'integer', default: 3430 }],
        scripts: { install: '#!/bin/sh\n', uninstall: '#!/bin/sh\n' },
        sha256: { install: '0'.repeat(64), uninstall: '0'.repeat(64) },
        publish: { label: 'Web', host: '127.0.0.1', portParam: 'web_port', port: 3430 },
        writes: [],
      },
    };
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      manifests: [v1Manifest],
      installedDetail: {
        'demo-v1/demo-v1': {
          manifestId: 'demo-v1',
          instance: 'demo-v1',
          version: '0.1.0',
          schema: 2,
          source: 'manifest',
          units: [{ name: 'demo-v1.service', scope: 'user', active: true, state: 'active' }],
        },
      },
    });
    renderWithRouter(<Harness />);
    await screen.findAllByText(/demo-v1/);
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('v1')).toBeTruthy();
    expect(within(drawer).queryByText('v2')).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '重启' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '查看日志' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /升级到/ })).toBeNull();

    await userEvent.click(within(drawer).getByRole('button', { name: '卸载' }));
    await userEvent.type(within(drawer).getByLabelText('输入 demo-v1 确认卸载'), 'demo-v1');
    const btns = within(drawer).getAllByRole('button', { name: '卸载' });
    await userEvent.click(btns[btns.length - 1]!);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/recipe_uninstall'))).toBe(true));
    expect(calls.some((c) => c.url.endsWith('/manifest_uninstall'))).toBe(false);
  });

  it('清单已被删除时退回记录里的 schema；单元 failed 显示 failed 与 danger 色调', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      manifests: [],
      installedDetail: {
        'gone/gone': {
          manifestId: 'gone',
          instance: 'gone',
          version: '1.0.0',
          schema: 2,
          source: 'manifest',
          units: [{ name: 'gone.service', scope: 'user', active: false, state: 'failed' }],
        },
      },
    });
    renderWithRouter(<Harness />);
    await screen.findAllByText(/gone/);
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('v2')).toBeTruthy();
    const failed = within(drawer).getByText('failed');
    expect(failed.className).toContain('ui-badge-danger');
  });

  it('同步错误 param_invalid（Worker 400）也定位字段：折叠区展开、字段标红、确认条保持打开，补填后重试成功', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      upgradeHttpError: {
        code: 'param_invalid',
        message: '模板缺少变量：params.link',
        details: { field: 'link', variable: 'params.link' },
      },
    });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));

    expect(await within(drawer).findByRole('button', { name: '补填后重试升级' })).toBeTruthy();
    const linkInput = within(drawer).getByLabelText('访问地址') as HTMLInputElement;
    expect(linkInput.getAttribute('aria-invalid') === 'true' || linkInput.className.includes('invalid')).toBe(true);
    expect(within(drawer).getAllByText('模板缺少变量：params.link').length).toBeGreaterThanOrEqual(1);

    await userEvent.type(linkInput, 'https://app.example.com');
    await userEvent.click(within(drawer).getByRole('button', { name: '补填后重试升级' }));
    await waitFor(() => expect(upgradeCallsOf(calls)).toHaveLength(2));
    expect(upgradeCallsOf(calls)[1]!.body!.params!.values).toEqual({ link: 'https://app.example.com' });
  });

  it('卸载遇到 param_invalid：提示去应用管理设置默认值，并带 ?manifest=<id> 链接', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({
      calls,
      uninstallHttpError: {
        code: 'param_invalid',
        message: '模板缺少变量：params.tag',
        details: { field: 'tag', variable: 'params.tag' },
      },
    });
    renderWithRouter(<Harness />);
    expect((await screen.findAllByText('demo-up')).length).toBeGreaterThanOrEqual(1);
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: '卸载' }));
    await userEvent.type(within(drawer).getByLabelText('输入 demo-up 确认卸载'), 'demo-up');
    const btns = within(drawer).getAllByRole('button', { name: '卸载' });
    await userEvent.click(btns[btns.length - 1]!);

    expect(await within(drawer).findByText('该应用清单的卸载步骤缺少参数 tag')).toBeTruthy();
    expect(within(drawer).getByText('到「设置 → 应用管理」为它设置默认值后重试。')).toBeTruthy();
    const link = within(drawer).getByRole('link', { name: '去应用管理设置默认值' }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toContain('tab=manifests');
    expect(link.getAttribute('href')).toContain('manifest=demo-up');
    // 升级路径不出现这条卸载提示
    expect(within(drawer).queryByRole('button', { name: '补填后重试升级' })).toBeNull();
  });

  it('390 宽：旧 Agent 提示与确认标题只放短句在 title，长句在可换行的 description', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls });
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();

    const hintDesc = within(drawer).getByText(/节点 Agent < 0\.8\.1 时不会记住安装参数/);
    expect(hintDesc.className).toContain('ui-banner-desc');
    const hintBanner = hintDesc.closest('.ui-banner')!;
    expect(hintBanner.querySelector('.ui-banner-title')?.textContent).toBe('节点 Agent 不记得安装参数');
    expect(hintBanner.querySelector('.ui-banner-action')).toBeNull();

    const confirmTitle = within(drawer).getByText('确认更新 / 重装 demo-up？');
    expect(confirmTitle.className).toContain('ui-banner-title');
    expect(confirmTitle.closest('.ui-banner')!.querySelector('.ui-banner-action')).toBeNull();
    expect(within(drawer).getByText(/将拉取最新版并重启服务/).className).toContain('ui-banner-desc');
  });

  it('升级轮询遇到短暂 502 hub_unreachable 时自动重试并在恢复后完成升级', async () => {
    let taskPolls = 0;
    let overviewCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/app-manifests') {
          return json({ appManifests: [upgradeManifest] });
        }
        if (url.includes('/overview')) {
          overviewCalls += 1;
          return json(makeOverviewResponse({ installedDetail: upInstalled }, '0.8.1'));
        }
        if (url.endsWith('/manifest_upgrade')) {
          return json({ ok: true, taskId: 'task-up-flaky' });
        }
        if (url.includes('/tasks/task-up-flaky')) {
          taskPolls += 1;
          if (taskPolls <= 2) {
            return json(
              { error: { code: 'hub_unreachable', message: 'Hub 不可达（连续失败后冷却中，稍后自动重试）' } },
              502,
            );
          }
          return json({
            task: {
              id: 'task-up-flaky',
              state: 'done',
              progress: 100,
              logs: ['upgraded ok'],
              result: {},
              error: null,
            },
          });
        }
        return json({});
      }),
    );

    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));

    expect(await within(drawer).findByText('upgraded ok')).toBeTruthy();
    await waitFor(() => expect(overviewCalls).toBeGreaterThanOrEqual(2));
    expect(taskPolls).toBe(3);
    expect(within(drawer).queryByText(/Hub 不可达/)).toBeNull();
  });

  it('按需查看访问凭据：打开抽屉不自动请求，点击后请求 manifest_access 并默认遮罩 secret', async () => {
    let accessCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/app-manifests') return json({ appManifests: [upgradeManifest] });
        if (url.includes('/overview')) {
          return json(makeOverviewResponse({ installedDetail: upInstalled }, '0.9.3'));
        }
        if (url.endsWith('/manifest_access')) {
          accessCalls += 1;
          return json({
            ok: true,
            result: {
              cards: [
                {
                  title: 'Web 管理页（点击登录）',
                  value: 'https://vm.example.com:2083/?k=tok-secret-1',
                  kind: 'url',
                  primary: true,
                  copy: true,
                },
                {
                  title: 'Web 登录 Key',
                  value: 'tok-secret-1',
                  kind: 'secret',
                  copy: true,
                },
              ],
            },
          });
        }
        return json({});
      }),
    );

    renderWithRouter(<Harness />);
    expect((await screen.findAllByText('demo-up')).length).toBeGreaterThanOrEqual(1);
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
    const drawer = await screen.findByRole('dialog');

    expect(accessCalls).toBe(0);
    expect(within(drawer).queryByText('tok-secret-1')).toBeNull();

    await userEvent.click(within(drawer).getByRole('button', { name: '查看访问凭据' }));
    expect(await within(drawer).findByText('Web 登录 Key')).toBeTruthy();
    expect(accessCalls).toBe(1);
    expect(within(drawer).queryByText('tok-secret-1')).toBeNull();
    expect(within(drawer).getByText('••••••••••••')).toBeTruthy();

    await userEvent.click(within(drawer).getByRole('button', { name: '显示' }));
    expect(within(drawer).getByText('tok-secret-1')).toBeTruthy();
  });

  it('卸载为 L3：须输入应用标识；关联发布站点默认保留并列出域名，主动勾选才删（ui-audit A-02）', async () => {
    const calls: Call[] = [];
    stubUpgradeNode({ calls });
    const site = normalizeCaddySite({
      name: 'demo-up-site',
      domain: 'demo.example.com',
      upstream: '127.0.0.1:3430',
    });
    if (!site) throw new Error('expected site');
    const onDeleteLinkedSite = vi.fn(async () => {});
    const onClose = vi.fn();

    renderWithRouter(
      <InstalledAppDrawer
        hubId="hub-1"
        hubName="hub-1"
        entry={demoUpEntry}
        linkedSite={site}
        onDeleteLinkedSite={onDeleteLinkedSite}
        onClose={onClose}
      />,
    );

    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: '卸载' }));
    // 抽屉内不叠第二个 Dialog
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const checkbox = within(drawer).getByRole('checkbox', {
      name: /同时删除关联的 Caddy 发布站点/,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(within(drawer).getByText(/受影响站点：demo-up-site（demo\.example\.com）/)).toBeTruthy();

    // 按钮顺序：取消在左、卸载在右；未输入名称时卸载禁用
    const confirmRow = within(drawer).getByRole('button', { name: '取消' }).parentElement!;
    const rowButtons = within(confirmRow).getAllByRole('button');
    expect(rowButtons.map((b) => b.textContent)).toEqual(['取消', '卸载']);
    const confirmBtn = rowButtons[1] as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    await userEvent.type(within(drawer).getByLabelText('输入 demo-up 确认卸载'), 'demo-u');
    expect(confirmBtn.disabled).toBe(true);
    await userEvent.type(within(drawer).getByLabelText('输入 demo-up 确认卸载'), 'p');
    expect(confirmBtn.disabled).toBe(false);

    // 默认不勾选 → 确认卸载不删站点
    await userEvent.click(confirmBtn);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDeleteLinkedSite).not.toHaveBeenCalled();

    // 重新打开 → 仍默认不勾选；主动勾选后确认卸载才调用 onDeleteLinkedSite(site)
    cleanup();
    const onDelete2 = vi.fn(async () => {});
    const onClose2 = vi.fn();
    renderWithRouter(
      <InstalledAppDrawer
        hubId="hub-1"
        hubName="hub-1"
        entry={demoUpEntry}
        linkedSite={site}
        onDeleteLinkedSite={onDelete2}
        onClose={onClose2}
      />,
    );
    const drawer2 = await screen.findByRole('dialog');
    await userEvent.click(within(drawer2).getByRole('button', { name: '卸载' }));
    const checkbox2 = within(drawer2).getByRole('checkbox', {
      name: /同时删除关联的 Caddy 发布站点/,
    }) as HTMLInputElement;
    expect(checkbox2.checked).toBe(false);
    await userEvent.click(checkbox2);
    await userEvent.type(within(drawer2).getByLabelText('输入 demo-up 确认卸载'), 'demo-up');
    await userEvent.click(within(drawer2).getAllByRole('button', { name: '卸载' }).at(-1)!);
    await waitFor(() => expect(onDelete2).toHaveBeenCalledWith(site));
    await waitFor(() => expect(onClose2).toHaveBeenCalledTimes(1));
  });

  it('卸载任务超过等待上限仍在运行：不判失败，提示仍在进行，可继续等待直到完成（ui-audit A-03）', async () => {
    let taskPolls = 0;
    let finish = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/app-manifests') return json({ appManifests: [upgradeManifest] });
        if (url.includes('/overview')) {
          return json(makeOverviewResponse({ installedDetail: upInstalled }, '0.8.1'));
        }
        if (url.endsWith('/manifest_upgrade')) return json({ ok: true, taskId: 'task-up-slow' });
        if (url.includes('/tasks/task-up-slow')) {
          taskPolls += 1;
          return json({
            task: {
              id: 'task-up-slow',
              state: finish ? 'done' : 'running',
              progress: finish ? 100 : 40,
              logs: finish ? ['slow upgrade ok'] : ['downloading…'],
              result: {},
              error: null,
            },
          });
        }
        return json({});
      }),
    );
    const onClose = vi.fn();
    renderWithRouter(
      <InstalledAppDrawer
        hubId="hub-1"
        hubName="hub-1"
        entry={demoUpEntry}
        view={undefined}
        pollIntervalMs={5}
        taskWaitMs={30}
        onClose={onClose}
      />,
    );
    const drawer = await screen.findByRole('dialog');
    // 无 view 时没有升级按钮：走卸载路径验证超时逻辑（升级与卸载共用 pollTask）
    await userEvent.click(within(drawer).getByRole('button', { name: '卸载' }));
    await userEvent.type(within(drawer).getByLabelText('输入 demo-up 确认卸载'), 'demo-up');
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/manifest_uninstall')) return json({ ok: true, taskId: 'task-up-slow' });
      if (url.includes('/tasks/task-up-slow')) {
        taskPolls += 1;
        return json({
          task: {
            id: 'task-up-slow',
            state: finish ? 'done' : 'running',
            progress: finish ? 100 : 40,
            logs: finish ? ['slow uninstall ok'] : ['removing…'],
            result: {},
            error: null,
          },
        });
      }
      return json({});
    });
    await userEvent.click(within(drawer).getAllByRole('button', { name: '卸载' }).at(-1)!);

    expect(await within(drawer).findByText('卸载仍在进行，可稍后查看')).toBeTruthy();
    expect(within(drawer).queryByText('卸载失败')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // 进行中禁止重复操作
    expect(
      (within(drawer).getByRole('button', { name: '卸载' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(taskPolls).toBeGreaterThanOrEqual(2);

    finish = true;
    await userEvent.click(within(drawer).getByRole('button', { name: '继续等待' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(within(drawer).queryByText('卸载仍在进行，可稍后查看')).toBeNull();
  });

  it('关闭抽屉后重新打开：自动接回进行中的升级任务并展示进度（ui-audit A-03）', async () => {
    let finish = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/app-manifests') return json({ appManifests: [upgradeManifest] });
        if (url.includes('/overview')) {
          return json(makeOverviewResponse({ installedDetail: upInstalled }, '0.8.1'));
        }
        if (url.endsWith('/manifest_upgrade')) return json({ ok: true, taskId: 'task-up-bg' });
        if (url.includes('/tasks/task-up-bg')) {
          return json({
            task: {
              id: 'task-up-bg',
              state: finish ? 'done' : 'running',
              progress: finish ? 100 : 30,
              logs: finish ? ['bg upgrade ok'] : ['still downloading'],
              result: {},
              error: null,
            },
          });
        }
        return json({});
      }),
    );
    renderWithRouter(<Harness />);
    const drawer = await openDrawerAndUpgrade();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认更新' }));
    expect(await within(drawer).findByText('still downloading')).toBeTruthy();
    // 关抽屉（任务仍在跑）
    await userEvent.click(within(drawer).getAllByRole('button', { name: '关闭' }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    finish = true;
    await userEvent.click(screen.getByRole('button', { name: '详情' }));
    const reopened = await screen.findByRole('dialog');
    expect(await within(reopened).findByText('bg upgrade ok')).toBeTruthy();
  });
});
