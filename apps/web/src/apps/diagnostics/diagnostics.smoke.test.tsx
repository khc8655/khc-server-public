// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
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

const hints = {
  hintsVersion: '2026-10-29.1',
  hints: [
    {
      code: 'khc.transport.unreachable',
      layer: 'transport',
      severity: 'error',
      title: '节点不可达',
      summary: '直连与隧道两条路都失败。',
      impact: '节点状态与全部远程操作不可用。',
      aliases: ['unreachable'],
      causes: ['网络阻断'],
      checks: [
        { text: '确认 Agent 服务', kind: 'manual', command: 'systemctl status khc-agent --no-pager' },
      ],
      fixes: [{ mode: 'manual', label: '人工排查网络与 Agent' }],
      readOnly: true,
      doc: 'docs/diagnostics.md §3.1',
    },
    {
      code: 'khc.config.pending_apply',
      layer: 'config',
      severity: 'info',
      title: '配置待生效',
      summary: '控制面有一项或多项配置尚未成功应用到节点。',
      impact: '节点仍按旧配置运行。',
      aliases: ['pending'],
      causes: ['保存后未点应用', 'apply 失败'],
      checks: [{ text: '对比 rev 与 appliedRev', kind: 'manual' }],
      fixes: [{ mode: 'action', actionId: 'app.apply', label: '重新应用', level: 'L2' }],
      readOnly: true,
      doc: 'docs/diagnostics.md §3.3',
    },
  ],
};

function problemCheck() {
  return {
    id: 'problem.demo-app.unit_failed',
    code: 'khc.demo-app.unit_failed',
    severity: 'error',
    title: '单元未运行',
    detail: 'demo 服务未运行',
    app: 'demo-app',
    evidence: { unit: 'demo.service', active: false },
    actions: [{ id: 'app.apply', label: '重新应用' }],
  };
}

function diagnosticBody(): Record<string, unknown> {
  if (mode === 'pending_apply_failed') {
    return {
      nodeId: 'tyo-1',
      generatedAt: NOW,
      durationMs: 250,
      hintsVersion: '2026-12-06.1',
      reachable: true,
      route: 'direct',
      via: 'tcp',
      checks: [
        {
          id: 'config.sync',
          code: 'khc.config.pending_apply',
          severity: 'warn',
          title: '配置应用失败',
          detail: '上次 apply 失败：应用失败，已自动回滚：命令执行失败 (rc=1): systemctl start wg-quick@khc0.service',
          evidence: { failed: 1, apps: 'wireguard（apply_failed）', errorCode: 'apply_failed' },
        },
      ],
    };
  }
  if (mode === 'ssh_bruteforce') {
    return {
      nodeId: 'tyo-1',
      generatedAt: NOW,
      durationMs: 240,
      hintsVersion: '2026-12-06.1',
      reachable: true,
      route: 'direct',
      via: 'tcp',
      checks: [
        {
          id: 'problem.host-ops.ssh_bruteforce',
          code: 'khc.host-ops.ssh_bruteforce',
          severity: 'warn',
          title: 'SSH 暴力破解告警',
          detail: '最近 24 小时检测到 120 次 SSH 登录失败',
          app: 'host-ops',
          evidence: { count: 120 },
        },
      ],
    };
  }
  if (mode === 'pending_apply') {
    return {
      nodeId: 'tyo-1',
      generatedAt: NOW,
      durationMs: 250,
      hintsVersion: '2026-10-29.1',
      reachable: true,
      route: 'direct',
      via: 'tcp',
      checks: [
        {
          id: 'config.sync',
          code: 'khc.config.pending_apply',
          severity: 'info',
          title: '配置待生效',
          detail: 'caddy-site rev 3 尚未在节点生效，请重新应用。',
          evidence: { pending: 1, oldestAgeSec: 10, apps: 'caddy-site rev 3' },
        },
      ],
    };
  }
  if (mode === 'offline') {
    return {
      nodeId: 'tyo-1',
      generatedAt: NOW,
      durationMs: 3200,
      hintsVersion: '2026-10-29.1',
      reachable: false,
      route: null,
      via: null,
      checks: [
        {
          id: 'transport.reachability',
          code: 'khc.transport.unreachable',
          severity: 'error',
          title: '节点不可达',
          detail: '直连与隧道均超时。',
        },
        {
          id: 'agent.offline',
          code: 'khc.agent.offline',
          severity: 'error',
          title: '节点已离线 12 分钟',
          detail: '最后一次成功连接在 12 分钟前。',
        },
      ],
    };
  }
  if (mode === 'ok') {
    return {
      nodeId: 'tyo-1',
      generatedAt: NOW,
      durationMs: 200,
      hintsVersion: '2026-10-29.1',
      reachable: true,
      route: 'direct',
      via: 'tcp',
      checks: [],
      ...(truncated ? { truncated: true } : {}),
    };
  }
  return {
    nodeId: 'tyo-1',
    generatedAt: NOW,
    durationMs: 300,
    hintsVersion: '2026-10-29.1',
    reachable: true,
    route: 'direct',
    via: 'tcp',
    checks: [problemCheck()],
    ...(truncated ? { truncated: true } : {}),
  };
}

let mode:
  | 'issue'
  | 'error'
  | 'ok'
  | 'offline'
  | 'pending'
  | 'pending_apply'
  | 'pending_apply_failed'
  | 'ssh_bruteforce' = 'issue';
let truncated = false;
let requests: { url: string; init?: RequestInit }[] = [];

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
  mode = 'issue';
  truncated = false;
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: [node] });
      if (url === '/api/v1/nodes/tyo-1') return json({ node });
      if (url === '/api/v1/nodes/tyo-1/overview') {
        return json({
          node,
          reachable: true,
          route: 'direct',
          via: 'fetch',
          error: null,
          state: { host: { hostname: 'hub-tyo' }, adapters: [], ports: [] },
          overview: emptyOverview,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({ apps: [], adapters: [], adaptersError: null });
      }
      if (url === '/api/v1/diagnostics/hints') return json(hints);
      if (url.startsWith('/api/v1/nodes/tyo-1/diagnostics')) {
        if (mode === 'pending') return new Promise<Response>(() => undefined);
        if (mode === 'error') return json({ error: { code: 'internal', message: '诊断链路失败' } }, 500);
        return json(diagnosticBody());
      }
      if (url === '/api/v1/nodes/tyo-1/apps/demo-app/apply') {
        mode = 'ok';
        return json({ ok: true, rev: 2, appliedRev: 2 });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard/apply') {
        mode = 'ok';
        return json({ ok: true, rev: 4, appliedRev: 4 });
      }
      if (url.endsWith('/apps/host-ops/call')) {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as { params?: { verb?: string; params?: Record<string, unknown> } })
          : undefined;
        const verb = body?.params?.verb;
        if (verb === 'svc.logs') {
          return json({
            ok: true,
            data: {
              unit: String(body?.params?.params?.unit ?? 'wg-quick@khc0.service'),
              lines: ['2026-12-06T08:00:00+00:00 hub wg-quick[123]: iptables: No chain/target/match'],
              count: 1,
            },
          });
        }
        if (verb === 'keys.list') {
          return json({ ok: true, data: { keys: [], count: 0 } });
        }
        if (verb === 'ssh.users') {
          return json({ ok: true, data: { users: ['root'], currentUser: 'root' } });
        }
        // 服务段挂载即读取 svc.list；返回空列表避免错误横幅与诊断抽屉的重试按钮混淆。
        return json({ ok: true, data: { services: [] } });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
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

describe('主机运维页诊断入口与唯一抽屉（ui-redesign §4）', () => {
  it('入口进抽屉，行点击看详情并直接执行适配器上报的安全动作', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    const entry = await screen.findByRole('button', { name: /^诊断检查/ });
    await userEvent.click(entry);

    expect(await screen.findByText('1 项需要处理')).toBeTruthy();
    const row = (await screen.findAllByText('单元未运行'))
      .map((element) => element.closest('button'))
      .find((element): element is HTMLButtonElement => element !== null);
    if (!row) throw new Error('missing diagnostics row');
    await userEvent.click(row);

    expect(await screen.findByText('根因')).toBeTruthy();
    expect((await screen.findAllByText('demo 服务未运行')).length).toBeGreaterThan(0);
    expect(await screen.findByText('unit')).toBeTruthy();
    expect(await screen.findByText('该应用问题由适配器上报，按说明与技术信息处理')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '重新应用' }));
    await waitFor(() => {
      expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/apps/demo-app/apply')).toBe(true);
    });
    expect((await screen.findAllByText('已处理，正在重新检查')).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect((await screen.findAllByText('未发现需要处理的问题')).length).toBeGreaterThan(0);
  });

  it('无问题时仍保留手动诊断入口，打开后才检查', async () => {
    mode = 'ok';
    await renderRoute('/hubs/tyo-1/ops');
    expect(await screen.findByRole('navigation', { name: '主机运维' })).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    expect((await screen.findAllByText('未发现需要处理的问题')).length).toBeGreaterThan(0);
  });

  it('截断时提示仅显示部分项目', async () => {
    mode = 'issue';
    truncated = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    expect(await screen.findByText('检查结果已截断，仅显示部分项目')).toBeTruthy();
  });

  it('诊断请求超时显示错误与重试', async () => {
    mode = 'pending';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderRoute('/hubs/tyo-1/ops');
      expect(await screen.findByRole('navigation', { name: '主机运维' })).toBeTruthy();
      await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(await screen.findByText('无法完成检查')).toBeTruthy();
      expect(await screen.findByText('诊断检查超时')).toBeTruthy();
      expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('面板级错误显示无法完成检查与重试', async () => {
    mode = 'error';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    expect(await screen.findByText('无法完成检查')).toBeTruthy();
    expect(await screen.findByText('诊断链路失败')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('节点不可达显示离线提示，且没有问题动作', async () => {
    mode = 'offline';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    expect((await screen.findAllByText('节点离线')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('显示上次检查结果，恢复连接后可重新检查')).length).toBeGreaterThan(0);
    const row = (await screen.findAllByText('节点不可达'))
      .map((element) => element.closest('button'))
      .find((element): element is HTMLButtonElement => element !== null);
    if (!row) throw new Error('missing offline row');
    await userEvent.click(row);
    expect(await screen.findByText('根因')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新应用' })).toBeNull();
    expect(await screen.findByText('人工处理')).toBeTruthy();
  });

  it('pending_apply 检查项在前端标明具体待生效模块名称', async () => {
    mode = 'pending_apply';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    expect((await screen.findAllByText('应用站点：配置待生效')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/应用站点（caddy-site） rev 3 尚未在节点生效/)).length).toBeGreaterThan(0);
  });

  it('wireguard（apply_failed）展示针对性排障命令、直达日志/模块链接与一键重新应用', async () => {
    mode = 'pending_apply_failed';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));

    const row = (await screen.findAllByText('内网穿透：配置应用失败'))
      .map((element) => element.closest('button'))
      .find((element): element is HTMLButtonElement => element !== null);
    if (!row) throw new Error('missing failed apply row');
    await userEvent.click(row);

    expect(await screen.findByText(/缺少 iptables 等运行依赖导致 PostUp 失败/)).toBeTruthy();
    expect(await screen.findByText(/systemctl status wg-quick@khc0\.service --no-pager/)).toBeTruthy();
    expect(screen.queryByText(/对比 rev 与 appliedRev/)).toBeNull();
    expect(screen.queryByText('人工处理')).toBeNull();

    const wgLink = await screen.findByRole('link', { name: '前往内网穿透页' });
    expect(wgLink.getAttribute('href')).toBe('/hubs/tyo-1/wireguard');
    const logsLink = await screen.findByRole('link', { name: '查看 wg-quick@khc0.service 日志' });
    expect(logsLink.getAttribute('href')).toBe('/hubs/tyo-1/ops?unit=wg-quick%40khc0.service');

    await userEvent.click(screen.getByRole('button', { name: '复制诊断报告' }));
    const clipboardMock = navigator.clipboard.writeText as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => {
      expect(clipboardMock).toHaveBeenCalled();
    });
    const reportText = String(clipboardMock.mock.calls.at(-1)?.[0] ?? '');
    expect(reportText).toContain('可以这样处理:');
    expect(reportText).toContain('- [操作] 重新应用');
    expect(reportText).toContain('- [跳转] 前往内网穿透页 (/hubs/tyo-1/wireguard)');
    expect(reportText).toContain('systemctl status wg-quick@khc0.service --no-pager');

    await userEvent.click(screen.getByRole('button', { name: '重新应用' }));
    await waitFor(() => {
      expect(requests.some((item) => item.url === '/api/v1/nodes/tyo-1/apps/wireguard/apply')).toBe(true);
    });
  });

  it('点击失败单元日志深链自动关闭诊断并打开 svc-logs 抽屉', async () => {
    mode = 'pending_apply_failed';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    const row = (await screen.findAllByText('内网穿透：配置应用失败'))
      .map((element) => element.closest('button'))
      .find((element): element is HTMLButtonElement => element !== null);
    if (!row) throw new Error('missing failed apply row');
    await userEvent.click(row);

    await userEvent.click(await screen.findByRole('link', { name: '查看 wg-quick@khc0.service 日志' }));
    expect(await screen.findByRole('heading', { name: /wg-quick@khc0\.service/ })).toBeTruthy();
    expect(await screen.findByText(/iptables: No chain\/target\/match/)).toBeTruthy();
  });

  it('ssh_bruteforce 适配器问题展示非通用攻略并支持 ?seg=keys 跳转', async () => {
    mode = 'ssh_bruteforce';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^诊断检查/ }));
    const row = (await screen.findAllByText('SSH 暴力破解告警'))
      .map((element) => element.closest('button'))
      .find((element): element is HTMLButtonElement => element !== null);
    if (!row) throw new Error('missing ssh row');
    await userEvent.click(row);

    expect(screen.queryByText('该应用问题由适配器上报，按说明与技术信息处理')).toBeNull();
    expect(await screen.findByText(/公网暴露 22 端口且仍开启密码登录/)).toBeTruthy();
    const sshLink = await screen.findByRole('link', { name: /前往 SSH 访问管理/ });
    await userEvent.click(sshLink);

    await waitFor(() => {
      const hostCalls = requests.filter((r) => r.url.endsWith('/apps/host-ops/call') && r.init?.body);
      expect(
        hostCalls.some((r) => {
          const parsed = JSON.parse(String(r.init!.body)) as { params?: { verb?: string } };
          return parsed.params?.verb === 'keys.list' || parsed.params?.verb === 'ssh.users';
        }),
      ).toBe(true);
    });
  });
});
