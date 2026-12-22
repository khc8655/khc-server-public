// @vitest-environment jsdom
/**
 * 发布应用流程的安装入口（docs/hosted-apps.md §3）：
 * 安装选项只在「发布应用 → 上游来源 = 从应用目录安装应用」里出现，
 * 目标不是本机时不提供；装完由清单声明的端口自动填上游。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import type { Node } from '@khc/contracts';
import { hubStateQueryOptions } from '../../data/queries';
import { SiteDrawer } from './SiteDrawer';
import {
  advancedSectionHasError,
  createForm,
  drawerBlockingErrors,
  type SiteErrors,
  type SiteFormState,
} from './siteForm';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const node: Node = {
  id: 'hub-1',
  name: 'app-1',
  endpoint: 'https://app.example.com:2053',
  tunnelEndpoint: null,
  liveEndpoint: null,
  domain: 'app.example.com',
  accessMode: 'domain',
  tunnelId: null,
  allowInsecure: false,
  preferredRoute: 'direct',
  status: 'online',
  lastSeenAt: 1_700_000_000,
  createdAt: 1,
  updatedAt: 2,
};

const magpie = {
  id: 'magpie',
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  manifest: {
    schema: 2,
    name: 'magpie',
    version: '0.1.4265',
    runtime: { mode: 'create', user: 'khc-app-magpie', linger: true },
    params: [
      { key: 'port', type: 'integer', label: '网关端口', default: 3425, min: 1024, max: 65535 },
      {
        key: 'web_port',
        type: 'integer',
        label: 'Web 管理页端口',
        default: 3430,
        min: 1024,
        max: 65535,
      },
      { key: 'public_url', type: 'string', label: 'Caddy 发布后的对外地址（可选）', default: '', derive: 'endpoint:web.publicUrl' },
    ],
    scripts: { install: '#!/bin/sh\n', uninstall: '#!/bin/sh\n' },
    sha256: { install: '0'.repeat(64), uninstall: '0'.repeat(64) },
    endpoints: [{ id: 'web', label: 'Web 管理页', protocol: 'http', bind: 'loopback', portParam: 'web_port', publish: 'caddy' }],
    writes: [],
  },
};

let polls = 0;

function stubApi() {
  polls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/app-manifests') return json({ appManifests: [magpie] });
      if (url === '/api/v1/nodes/hub-1/apps/app-catalog/manifest_install') {
        return json({ ok: true, accepted: true, taskId: 'task-9', result: { taskId: 'task-9' } });
      }
      if (url === '/api/v1/nodes/hub-1/tasks/task-9') {
        polls += 1;
        const state = polls === 1 ? 'running' : 'done';
        return json({
          task: {
            id: 'task-9',
            state,
            progress: state === 'done' ? 100 : 60,
            logs: ['安装 magpie'],
            result: {},
            error: null,
          },
        });
      }
      return json({ error: { code: 'not_found', message: url } }, 404);
    }),
  );
}

function Harness({
  initial,
  nodeOverride,
  existingSites,
  certificates = [],
  existingDomains = [],
  saveError = null,
  errors = {},
}: {
  initial?: Partial<SiteFormState>;
  nodeOverride?: Node;
  existingSites?: import('../../data/sites').CaddySite[];
  certificates?: { id: string; name: string; domains: string[]; notAfter: number | null }[];
  existingDomains?: string[];
  saveError?: string | { message: string; details?: string | null; hint?: string | null } | null;
  errors?: SiteErrors;
}) {
  const [form, setForm] = useState<SiteFormState>(() => ({ ...createForm(), ...initial }));
  return (
    <SiteDrawer
      form={form}
      errors={errors}
      saveError={saveError}
      saving={false}
      hubId="hub-1"
      hubName="app-1"
      node={nodeOverride ?? node}
      certificates={certificates}
      peers={[{ name: 'peer-a', host: '10.20.30.40' }]}
      existingDomains={existingDomains}
      existingSites={existingSites}
      onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
      onClose={() => {}}
      onSave={() => {}}
      onDelete={async () => {}}
    />
  );
}

function renderDrawer(
  initial?: Partial<SiteFormState>,
  options?: {
    nodeOverride?: Node;
    existingSites?: import('../../data/sites').CaddySite[];
    certificates?: { id: string; name: string; domains: string[]; notAfter: number | null }[];
    existingDomains?: string[];
    listeningItems?: { proto: string; address: string; port: number; process?: string }[];
    saveError?: string | { message: string; details?: string | null; hint?: string | null } | null;
    errors?: SiteErrors;
  },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (options?.listeningItems) {
    client.setQueryData(hubStateQueryOptions(node.id).queryKey, {
      reachable: true,
      route: 'direct',
      via: 'fetch',
      error: null,
      state: {
        host: {},
        adapters: [],
        ports: [
          { proto: 'tcp', port: 8440, app: 'caddy' },
          { proto: 'tcp', port: 9000, app: 'port-forward' },
        ],
        ops: {
          network: {
            listening: { items: options.listeningItems },
          },
        },
      },
    });
  }
  render(
    <QueryClientProvider client={client}>
      <Harness
        initial={initial}
        nodeOverride={options?.nodeOverride}
        existingSites={options?.existingSites}
        certificates={options?.certificates}
        existingDomains={options?.existingDomains}
        saveError={options?.saveError}
        errors={options?.errors}
      />
    </QueryClientProvider>,
  );
}

describe('站点抽屉上游配置（精简版）', () => {
  beforeEach(stubApi);
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('反代目标直接同行显示目标主机与目标端口，默认 127.0.0.1 并实时更新顶部路由预览', async () => {
    renderDrawer({ domains: 'svc.example.com', listenPort: 2083 });

    expect((screen.getByLabelText(/^目标主机/) as HTMLInputElement).value).toBe('127.0.0.1');
    expect(screen.queryByLabelText('目标来源')).toBeNull();
    expect(screen.queryByLabelText(/从已有域名选择/)).toBeNull();
    expect(screen.queryByRole('button', { name: '打开安装并发布向导' })).toBeNull();
    expect(screen.queryByText('启用')).toBeNull();
    expect(document.getElementById('site-upstreams')).toBeNull();

    const portInput = screen.getByLabelText(/^目标端口/) as HTMLInputElement;
    await userEvent.clear(portInput);
    await userEvent.type(portInput, '3430');
    expect(screen.getByText('127.0.0.1:3430')).toBeTruthy();
  });

  it('目标主机下拉可选 Peer 并实时更新预览，支持手输任意自定义地址', async () => {
    renderDrawer({ domains: 'svc.example.com', listenPort: 2083 });
    await userEvent.click(screen.getByRole('button', { name: '选择目标主机' }));
    await userEvent.click(screen.getByRole('option', { name: /10\.20\.30\.40/ }));

    expect(document.getElementById('site-upstreams')).toBeNull();
    expect((screen.getByLabelText(/^目标主机/) as HTMLInputElement).value).toBe('10.20.30.40');
    await userEvent.type(screen.getByLabelText(/^目标端口/), '9000');
    expect(screen.getByText('10.20.30.40:9000')).toBeTruthy();

    // 支持直接手输其它内网/域名地址（无需切模式），且复杂多上游格式保留完整编辑入口
    await userEvent.clear(screen.getByLabelText(/^目标主机/));
    await userEvent.type(screen.getByLabelText(/^目标主机/), '192.168.1.10');
    expect(screen.getByText('192.168.1.10:9000')).toBeTruthy();
  });

  it('编辑已有站点展示「启用」开关，且路径路由收纳进「高级」；支持多上游切换', async () => {
    renderDrawer({ domains: 'new.example.com', listenPort: 2083 });
    expect((screen.getByLabelText(/^目标主机/) as HTMLInputElement).value).toBe('127.0.0.1');
    expect(screen.getByLabelText('应用名称')).toBeTruthy();
    expect(screen.queryByText('路径路由')).toBeNull();

    cleanup();

    renderDrawer({
      mode: 'edit',
      domains: 'old.example.com',
      listenPort: 2083,
      upstreams: '192.168.1.10:8080',
    });
    expect((screen.getByLabelText(/^目标主机/) as HTMLInputElement).value).toBe('192.168.1.10');
    expect((screen.getByLabelText(/^目标端口/) as HTMLInputElement).value).toBe('8080');
    expect(screen.getByText('启用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '打开安装并发布向导' })).toBeNull();
    // 可按需切换为多上游格式输入
    await userEvent.click(screen.getByRole('button', { name: /多上游/ }));
    expect(screen.getByLabelText(/^上游地址/)).toBeTruthy();
    // 瘦身：精简掉低频企业反代细项与抽屉内重复删除
    expect(screen.getByLabelText('应用名称')).toBeTruthy();
    expect(screen.queryByLabelText('站点名称')).toBeNull();
    expect(screen.queryByLabelText('负载均衡')).toBeNull();
    expect(screen.queryByLabelText('健康检查路径')).toBeNull();
    expect(screen.queryByLabelText('仅允许 TLS 1.3')).toBeNull();
    expect(screen.queryByLabelText('最大请求体')).toBeNull();
    expect(screen.queryByLabelText('日志路径')).toBeNull();
    expect(screen.queryByRole('button', { name: '删除此站点' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '高级' }));
    expect(screen.getByText('路径路由')).toBeTruthy();
    expect(screen.getByText('响应头')).toBeTruthy();
  });

  it('顶部实时路由预览完整显示访问地址与转发目标', () => {
    renderDrawer({
      name: 'llmproxy',
      domains: 'app.example.com',
      listenPort: 8443,
      upstreams: '127.0.0.1:8787',
    });
    expect(screen.getByText('对外访问预览')).toBeTruthy();
    expect(screen.getByText('https://app.example.com:8443')).toBeTruthy();
    expect(screen.getByText('127.0.0.1:8787')).toBeTruthy();
    expect((screen.getByLabelText('应用名称') as HTMLInputElement).value).toBe('llmproxy');
  });

  it('对外端口与本机应用端口或 Agent 端口冲突时内联报错，点「改用推荐端口」一键修复', async () => {
    renderDrawer({
      name: 'llmproxy',
      domains: 'app.example.com',
      listenPort: 8787,
      upstreams: '127.0.0.1:8787',
    });
    expect(screen.getByText(/对外端口不能与本机应用端口（8787）相同/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '改用推荐端口 443' }));
    expect((screen.getByLabelText('对外端口') as HTMLInputElement).value).toBe('443');
    expect(screen.queryByText(/对外端口不能与本机应用端口/)).toBeNull();

    cleanup();

    renderDrawer(
      {
        name: 'llmproxy',
        domains: 'app.example.com',
        listenPort: 443,
        upstreams: '127.0.0.1:8787',
      },
      { nodeOverride: { ...node, endpoint: 'https://app.example.com:443' } },
    );
    expect(screen.getByText('端口 443 已被本节点 Agent 占用，请改用其他对外端口。')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '改用推荐端口 8443' }));
    expect((screen.getByLabelText('对外端口') as HTMLInputElement).value).toBe('8443');
    expect(screen.queryByText(/已被本节点 Agent 占用/)).toBeNull();
  });

  it('.test 非公网域名搭配自动签发时提示警告并支持一键切换为节点域名', async () => {
    renderDrawer({
      name: 'llmproxy',
      domains: 'khc9099.test',
      listenPort: 8443,
      upstreams: '127.0.0.1:8787',
      tlsMode: 'auto',
    });
    expect(screen.getByText('当前域名无法自动签发公网证书')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '改用节点域名 app.example.com' }));
    expect((screen.getByLabelText(/^域名/) as HTMLInputElement).value).toBe('app.example.com');
    expect(screen.queryByText('当前域名无法自动签发公网证书')).toBeNull();
  });

  it('域名框关联 datalist 候选并在匹配证书库时自动切换手动模式与证书；失败展示 details 与 hint', async () => {
    renderDrawer(
      { name: 'magpie', listenPort: 2583, upstreams: '127.0.0.1:3430', tlsMode: 'auto' },
      {
        existingDomains: ['hw.16666.cyou'],
        certificates: [
          {
            id: 'cert-wild',
            name: '16666.cyou wildcard',
            domains: ['*.16666.cyou'],
            notAfter: Math.floor(Date.now() / 1000) + 86400 * 60,
          },
        ],
        saveError: {
          message: '应用失败，已自动回滚：caddy reload 失败',
          details: 'systemctlStderr: caddy.service is not active, cannot reload.',
          hint: '节点上的 Caddy 服务当前未启动：请先在应用页右上角「Caddy 服务」启动 Caddy。',
        },
      },
    );

    const domainInput = screen.getByLabelText(/^域名/) as HTMLInputElement;
    expect(domainInput.getAttribute('role')).toBe('combobox');
    await userEvent.click(screen.getByRole('button', { name: '选择域名' }));
    expect(screen.getByRole('option', { name: 'hw.16666.cyou' })).toBeTruthy();

    await userEvent.click(screen.getByRole('option', { name: 'hw.16666.cyou' }));
    expect(screen.getByLabelText(/^TLS 模式/).getAttribute('data-value')).toBe('manual');
    expect(screen.getByLabelText(/^证书/).getAttribute('data-value')).toBe('cert-wild');

    expect(screen.getByText('应用失败，已自动回滚：caddy reload 失败')).toBeTruthy();
    expect(screen.getByText(/caddy\.service is not active, cannot reload\./)).toBeTruthy();
    expect(screen.getByText(/节点上的 Caddy 服务当前未启动/)).toBeTruthy();
  });
});

describe('站点抽屉校验失败定位（ui-audit A-04）', () => {
  beforeEach(stubApi);
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('高级区字段有错：自动展开、字段显示错误、给出汇总并聚焦第一个错误字段', async () => {
    renderDrawer(
      { basicUser: '', basicPassword: 'secret' },
      { errors: { basic: '请填写用户名' } },
    );
    const toggle = screen.getByRole('button', { name: '高级' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('请填写用户名')).toBeTruthy();
    expect(screen.getByText('有 1 处需要修改，已定位到第一处')).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.id).toBe('site-basic-user'));
  });

  it('没有错误时高级区保持收起、不显示汇总', () => {
    renderDrawer();
    expect(screen.getByRole('button', { name: '高级' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/处需要修改/)).toBeNull();
  });

  it('抽屉不渲染的字段（maxBodyBytes）不参与阻断；高级区字段集合判定', () => {
    expect(drawerBlockingErrors({ maxBodyBytes: 'x', name: 'y' })).toEqual({ name: 'y' });
    expect(advancedSectionHasError({ ips: 'bad' })).toBe(true);
    expect(advancedSectionHasError({ headers: 'bad' })).toBe(true);
    expect(advancedSectionHasError({ name: 'bad', upstreams: 'bad' })).toBe(false);
  });

  it('节点声明开放端口池后，在对外端口下拉完整列出全部空闲端口并可一键填入', async () => {
    renderDrawer(
      { domains: 'svc.example.com', listenPort: 2083 },
      {
        nodeOverride: {
          ...node,
          openPorts: [
            { port: '443', proto: 'both', note: 'web' },
            { port: '2053', proto: 'tcp', note: 'agent' },
            { port: '8440-8450', proto: 'tcp', note: 'pool' },
          ],
        },
      },
    );
    await userEvent.click(screen.getByRole('button', { name: '选择对外端口' }));
    // 2053 是节点 Agent 端口，应从候选里排除
    expect(screen.queryByRole('option', { name: /^2053\b/ })).toBeNull();
    // 超过 8 个限制的 8449/8450 也应全部出现
    expect(screen.getByRole('option', { name: /^8449\b/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('option', { name: /^8450\b/ }));
    expect((screen.getByLabelText(/^对外端口/) as HTMLInputElement).value).toBe('8450');
  });

  it('目标端口指向本机时过滤掉系统端口与 Caddy/Agent/socat 进程，仅留应用监听端口', async () => {
    renderDrawer(
      { domains: 'svc.example.com', listenPort: 8441 },
      {
        listeningItems: [
          { proto: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd' },
          { proto: 'tcp', address: '127.0.0.53', port: 53, process: 'systemd-resolved' },
          { proto: 'tcp', address: '127.0.0.1', port: 2019, process: 'caddy' },
          { proto: 'tcp', address: '0.0.0.0', port: 2053, process: 'python3' },
          { proto: 'tcp', address: '0.0.0.0', port: 8440, process: 'caddy' },
          { proto: 'tcp', address: '0.0.0.0', port: 9000, process: 'socat' },
          { proto: 'tcp', address: '0.0.0.0', port: 9120, process: 'hermes' },
        ],
      },
    );

    await userEvent.click(screen.getByRole('button', { name: '选择目标端口' }));
    expect(screen.getByRole('option', { name: /9120.*hermes/ })).toBeTruthy();
    for (const noisePort of ['22', '53', '2019', '2053', '8440', '9000']) {
      expect(screen.queryByRole('option', { name: new RegExp(`^${noisePort}\\b`) })).toBeNull();
    }
  });

  it('手动证书缺失或不匹配时提供「为 <域名> 签发证书」直达并在点击时暂存草稿（#257）', async () => {
    window.sessionStorage.clear();
    renderDrawer({
      name: 'demo-app',
      domains: 'app.example.com',
      tlsMode: 'manual',
      upstreams: '127.0.0.1:9000',
    });

    const link = screen.getByRole('link', { name: '为 app.example.com 签发证书' });
    const href = link.getAttribute('href') ?? '';
    expect(href).toContain('/settings?');
    expect(href).toContain('tab=certs');
    expect(href).toContain('drawer=issue');
    expect(href).toContain('domains=app.example.com');
    expect(href).toContain('return=%2Fhubs%2Fhub-1%2Fsites%3Fdrawer%3Dsite%3Anew');

    await userEvent.click(link);
    const saved = window.sessionStorage.getItem('khc:site-drawer-draft:hub-1');
    expect(saved).toBeTruthy();
    expect(JSON.parse(saved!)).toMatchObject({
      name: 'demo-app',
      domains: 'app.example.com',
      upstreams: '127.0.0.1:9000',
    });
  });
});
