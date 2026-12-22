// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp, jsonResponse as json } from '../../test/renderApp';

const NOW = Math.floor(Date.now() / 1000);
const SHA = 'b'.repeat(64);
const URL = 'https://example.com/khc-agent-0.2.0.tar.gz';

let nodeStatus: 'online' | 'offline' = 'online';
let commandFails = false;
let reportedAgentVersion = '1.2.3';
let releasesMock = [{ version: '0.2.0', url: URL, sha256: SHA }];
let requests: { url: string; init?: RequestInit }[] = [];

const node = {
  id: 'tyo-1',
  name: 'tyo-1',
  endpoint: 'https://203.0.113.10:8880',
  tunnelEndpoint: null,
  liveEndpoint: null,
  preferredRoute: 'direct',
  status: nodeStatus,
  lastSeenAt: NOW - 60,
  createdAt: 1,
  updatedAt: 2,
};

const mode = {
  nodeId: 'tyo-1',
  mode: 'wg',
  state: 'wg',
  desired: { wireguardEnabled: true },
  effective: {
    reachable: true,
    wireguardRunning: true,
    caddyActive: true,
    caddyValidateOk: true,
    appliedRev: 1,
  },
  counts: { peers: 0, enabledPeers: 0, forwards: 0, sites: 0, wgDependentSites: 0 },
  blockers: [],
  warnings: [],
  checkedAt: NOW,
};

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
  nodeStatus = 'online';
  commandFails = false;
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [{ ...node, status: nodeStatus }] });
      if (url === '/api/v1/nodes/tyo-1') return json({ node: { ...node, status: nodeStatus } });
      if (url === '/api/v1/nodes/tyo-1/mode') return json(mode);
      if (url === '/api/v1/nodes/tyo-1/overview') {
        return json({
          node: { ...node, status: nodeStatus },
          reachable: nodeStatus === 'online',
          route: 'direct',
          via: 'tcp',
          error: null,
          state: {
            host: { hostname: 'hub-tyo' },
            adapters: [],
            ports: [],
            agent: { version: reportedAgentVersion, serverTime: NOW, mode: 'wg' },
          },
          overview: emptyOverview,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({ apps: [], adapters: [], adaptersError: null });
      }
      if (url === '/api/v1/agent/releases') {
        return json({ releases: releasesMock });
      }
      if (url.endsWith('/agent/upgrade')) {
        return json({ ok: true, accepted: true, fromVersion: '0.1.4', targetVersion: '0.2.0' }, 202);
      }
      if (url.endsWith('/agent/install-command') || url.endsWith('/agent/upgrade-command') || url.endsWith('/agent/uninstall-command')) {
        if (commandFails) return json({ error: { code: 'agent_command_failed', message: '无法生成命令' } }, 500);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const kind = url.includes('uninstall') ? 'uninstall' : url.includes('upgrade') ? 'upgrade' : 'install';
        return json({
          command: `curl -fsSL 'https://panel.example.com/api/v1/bootstrap/bt_${kind}_1234567890abcd' | sudo bash`,
          script: `#!/usr/bin/env bash\n# ${kind}\n${String(body.packageUrl)}`,
          expiresAt: NOW + 7200,
          mode: body.mode ?? (kind === 'uninstall' ? undefined : 'system'),
          packageUrl: body.packageUrl,
          sha256: body.sha256,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/agent/rotate-token') {
        return json({ ok: true });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  window.sessionStorage.clear();
  reportedAgentVersion = '1.2.3';
  releasesMock = [{ version: '0.2.0', url: URL, sha256: SHA }];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
  mockApi();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderRoute(path: string) {
  renderApp(path);
}

async function openInstall() {
  await userEvent.click(await screen.findByRole('button', { name: '安装 Agent' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
}

async function fillPackage(url = URL, sha = SHA) {
  const advanced = screen.getByRole('button', { name: '高级' });
  if (advanced.getAttribute('aria-expanded') !== 'true') {
    await userEvent.click(advanced);
  }
  fireEvent.change(screen.getByLabelText('安装包地址'), { target: { value: url } });
  fireEvent.change(screen.getByLabelText('sha256'), { target: { value: sha } });
}

describe('Agent 命令 UI', () => {
  it('展示 Agent 版本/运行模式/最后在线并自动生成复制命令', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('Agent')).toBeTruthy();
    expect(await screen.findByText('v1.2.3')).toBeTruthy();
    expect((await screen.findAllByText('组网节点')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/最后在线/)).length).toBeGreaterThan(0);

    await openInstall();
    expect(screen.queryByText(/启用 Agent 自签 HTTPS/)).toBeNull();
    expect(screen.queryByLabelText('证书域名（CN）')).toBeNull();
    // 包 URL 与 sha256 默认收进「高级」，进入安装抽屉即自动生成命令
    expect(screen.queryByLabelText('安装包地址')).toBeNull();
    const command = await screen.findByText(/bootstrap\/bt_install_/);
    expect(command).toBeTruthy();
    expect(screen.getByText(/以下短期一行引导命令将在 2 小时后自动失效/)).toBeTruthy();
    expect(screen.queryByText(/节点令牌/)).toBeNull();
    const drawer = screen.getAllByRole('dialog').at(-1);
    if (!drawer) throw new Error('missing agent drawer');
    expect(within(drawer).getByRole('button', { name: '下载脚本' })).toBeTruthy();
    await userEvent.click(within(drawer).getByRole('button', { name: '复制' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());

    const post = requests.find((item) => item.url.endsWith('/agent/install-command'));
    expect(post).toBeTruthy();
    expect(JSON.parse(String(post?.init?.body))).toMatchObject({
      mode: 'system',
      packageUrl: URL,
      sha256: SHA,
    });
  });

  it('重置令牌：L3 确认调用 rotate-token 后自动打开安装抽屉并生成新的一行命令', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '重置令牌' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('重置节点 Agent 令牌？')).toBeTruthy();
    const confirmBtn = within(confirmDialog).getByRole('button', { name: '确认重置' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    await userEvent.type(within(confirmDialog).getByPlaceholderText('tyo-1'), 'tyo-1');
    expect(confirmBtn.disabled).toBe(false);
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/agent/rotate-token')).toBe(
        true,
      );
    });
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText(/bootstrap\/bt_install_/)).toBeTruthy();
    await userEvent.click(within(drawer).getByRole('button', { name: '高级' }));
    expect(await within(drawer).findByText(/khc-agent-0\.2\.0\.tar\.gz/)).toBeTruthy();
  });

  it('本地校验 URL 与 sha256 错误', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    await openInstall();
    await screen.findByText(/bootstrap\/bt_install_/);
    const beforeCalls = requests.filter((item) => item.url.endsWith('/agent/install-command')).length;
    await fillPackage('http://example.com/a.tgz', 'bad');
    await userEvent.click(screen.getByRole('button', { name: '重新生成' }));
    expect(await screen.findByText(/必须是 https/)).toBeTruthy();
    expect(await screen.findByText(/64 位十六进制/)).toBeTruthy();
    expect(requests.filter((item) => item.url.endsWith('/agent/install-command')).length).toBe(beforeCalls);
  });

  it('卸载命令免填包信息，带 purge；升级命令带 user 模式', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '卸载 Agent' }));
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing uninstall drawer');
    // 用户不知道包地址/sha256：卸载抽屉不再展示这两个字段。
    expect(within(drawer).queryByLabelText('安装包地址')).toBeNull();
    expect(within(drawer).queryByLabelText('sha256')).toBeNull();
    await userEvent.click(screen.getByRole('switch', { name: '同时删除配置与数据' }));
    await userEvent.click(screen.getByRole('button', { name: '生成命令' }));
    await waitFor(() => {
      expect(requests.some((item) => item.url.endsWith('/agent/uninstall-command'))).toBe(true);
    });
    const uninstall = requests.find((item) => item.url.endsWith('/agent/uninstall-command'));
    expect(JSON.parse(String(uninstall?.init?.body))).toMatchObject({ mode: 'system', purge: true });
    expect(JSON.parse(String(uninstall?.init?.body))).not.toHaveProperty('packageUrl');
    expect(within(drawer).getByText('运行模式')).toBeTruthy();
  });

  it('命令生成失败显示错误', async () => {
    commandFails = true;
    await renderRoute('/hubs/tyo-1/settings');
    await openInstall();
    expect(screen.queryByText(/启用 Agent 自签 HTTPS/)).toBeNull();
    expect(screen.queryByLabelText('证书域名（CN）')).toBeNull();
    expect(await screen.findByText(/无法生成命令/)).toBeTruthy();
  });

  it('节点离线时仍可生成安装/卸载命令，远程升级禁用', async () => {
    nodeStatus = 'offline';
    await renderRoute('/hubs/tyo-1/settings');
    const install = (await screen.findByRole('button', { name: '安装 Agent' })) as HTMLButtonElement;
    await waitFor(() => expect(screen.getAllByText('节点离线').length).toBeGreaterThan(0));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '远程升级' }) as HTMLButtonElement).disabled).toBe(true),
    );
    expect((screen.getByRole('button', { name: '安装 Agent' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '卸载 Agent' }) as HTMLButtonElement).disabled).toBe(false);
    expect((await screen.findAllByText('节点离线')).length).toBeGreaterThan(0);
  });

  it('远程升级：展示发布清单并在抽屉内一键下发 upgrade 接口', async () => {
    reportedAgentVersion = '0.1.0';
    await renderRoute('/hubs/tyo-1/settings');
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '远程升级' }) as HTMLButtonElement).disabled).toBe(false),
    );
    const upgrade = screen.getByRole('button', { name: '远程升级' });
    await userEvent.click(upgrade);
    const drawer = (await screen.findAllByRole('dialog')).at(-1);
    if (!drawer) throw new Error('missing upgrade drawer');
    expect(within(drawer).getByText('0.2.0')).toBeTruthy();
    // 抽屉已展示当前→目标版本与摘要，点击「下发升级」直接触发请求，不再二次弹窗或输版本号
    await userEvent.click(within(drawer).getByRole('button', { name: '下发升级' }));
    await waitFor(() => {
      expect(requests.some((item) => item.url.endsWith('/agent/upgrade'))).toBe(true);
    });
    const posted = requests.find((item) => item.url.endsWith('/agent/upgrade'));
    expect(JSON.parse(String(posted?.init?.body))).toMatchObject({ packageUrl: URL, sha256: SHA });
    expect((await screen.findAllByText(/升级指令已下发/)).length).toBeGreaterThan(0);
    // 卡片提示带目标版本（#10）
    expect(await screen.findByText(/升级到 v0\.2\.0 的指令已下发/)).toBeTruthy();
    // 下发后 60 秒内节流：升级按钮禁用并说明剩余秒数
    const again = screen.getByRole('button', { name: '远程升级' }) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    expect(again.closest('[title]')?.getAttribute('title') ?? again.getAttribute('title')).toMatch(
      /秒后可再次操作/,
    );
  });

  it('已是最新版本时远程升级禁用，不会重复下发同一版本（#10）', async () => {
    reportedAgentVersion = '0.2.0';
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('v0.2.0')).toBeTruthy();
    const upgrade = screen.getByRole('button', { name: '远程升级' }) as HTMLButtonElement;
    await waitFor(() => expect(upgrade.disabled).toBe(true));
    expect(upgrade.closest('[title]')?.getAttribute('title') ?? upgrade.getAttribute('title')).toBe(
      '已是最新版本',
    );
  });

  it('回滚下发后提示「回滚到 v… 的指令已下发」，不再误报升级（#10）', async () => {
    reportedAgentVersion = '0.2.0';
    releasesMock = [
      { version: '0.2.0', url: URL, sha256: SHA },
      { version: '0.1.0', url: URL, sha256: SHA },
    ];
    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '回滚 Agent' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: '下发回滚' }));
    expect(await screen.findByText(/回滚到 v0\.1\.0 的指令已下发/)).toBeTruthy();
    expect(screen.queryByText(/升级到 v.* 的指令已下发/)).toBeNull();
    const rollback = screen.getByRole('button', { name: '回滚 Agent' }) as HTMLButtonElement;
    expect(rollback.disabled).toBe(true);
  });

  it('390 宽度下 Agent 卡与抽屉可用', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      await renderRoute('/hubs/tyo-1/settings');
      await openInstall();
      expect(await screen.findByRole('dialog')).toBeTruthy();
      expect(await screen.findByRole('button', { name: '我已完成安装' })).toBeTruthy();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('节点版本落后发布清单时在 Agent 卡展示可升级徽标，版本仅保留在卡头且升级节奏提示收进抽屉', async () => {
    reportedAgentVersion = '0.6.0';
    releasesMock = [{ version: '0.6.5', url: URL, sha256: SHA }];
    await renderRoute('/hubs/tyo-1/settings');
    expect(await screen.findByText('v0.6.0')).toBeTruthy();
    expect(await screen.findByText('可升级到 v0.6.5')).toBeTruthy();
    expect(screen.queryByText('Agent 版本')).toBeNull();
    expect(screen.queryByText('升级间隔与排障说明')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '远程升级' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('升级间隔与排障说明')).toBeTruthy();
  });

  it('卸载 Agent 抽屉不展示安装场景提示横幅', async () => {
    await renderRoute('/hubs/tyo-1/settings');
    await userEvent.click(await screen.findByRole('button', { name: '卸载 Agent' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).queryByText(/安装命令按当前接入方式生成/)).toBeNull();
    expect(within(drawer).queryByText(/命令不包含节点令牌/)).toBeNull();
  });
});
