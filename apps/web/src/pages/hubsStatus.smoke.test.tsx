// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp, jsonResponse as json } from '../test/renderApp';

/**
 * 节点列表状态（#216：按节点并发探测，快的先渲染；无「未探测」）：
 * - 打开列表页即按节点并发请求 `POST /nodes/:id/probe`；
 * - 用户可见状态只有「探测中…」/「在线」/「离线」，不再有「未探测」；
 * - 探测请求失败才落到「未知」并给错误横幅；
 * - 手动「刷新状态」= 强制再探一轮（绕过 30s 结果复用）；60s 自动复核仅重探离线节点。
 */

function node(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    endpoint: 'http://203.0.113.10:8880',
    tunnelEndpoint: null,
    liveEndpoint: null,
    preferredRoute: 'direct',
    status: 'unknown',
    lastSeenAt: null,
    domain: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const NODES = [node('x86-2', 'x86-2'), node('dead-node', 'dead-node'), node('third', 'third')];

type ProbeMode = 'ok' | 'fail' | 'pending';

let probeMode: ProbeMode = 'ok';
let probeCalls = 0;
let probeCountsById: Record<string, number> = {};
/** 用例可覆盖单次探测返回（构造失联 N 天、恢复在线等场景） */
let probeResponse: () => { probedAt: number; nodes: Array<Record<string, unknown>> } = probeBody;
/** 允许用例替换 /nodes 列表返回（用于构造"租约仍是 online"的假在线场景） */
let listNodes: Record<string, unknown>[] = NODES;
let deletedIds: string[] = [];
let pendingResolvers: Array<{ id: string; resolve: (response: Response) => void }> = [];

function resolvePendingBatch(customBody?: { probedAt: number; nodes: Array<Record<string, unknown>> }): void {
  const snapshot = customBody ?? probeResponse();
  for (const entry of pendingResolvers) {
    const hit = snapshot.nodes.find((n) => n.id === entry.id) ?? snapshot.nodes[0]!;
    entry.resolve(json({ probedAt: snapshot.probedAt, node: hit }));
  }
  pendingResolvers = [];
}

function probeBody() {
  // 两个不可达节点都有近期上线记录 → 确认离线；从未上线的节点属于「待接入」（S-03），不在这里。
  const recent = Math.floor(Date.now() / 1000) - 60;
  return {
    probedAt: 1_700_000_000,
    nodes: [
      { id: 'x86-2', reachable: true, route: 'direct', via: 'tcp', error: null, lastSeenAt: 1_700_000_000 },
      { id: 'dead-node', reachable: false, route: 'direct', via: 'tcp', error: 'Hub 不可达', lastSeenAt: recent },
      { id: 'third', reachable: false, route: 'direct', via: 'tcp', error: 'Hub 不可达', lastSeenAt: recent },
    ],
  };
}

function mockApi() {
  probeMode = 'ok';
  probeCalls = 0;
  probeCountsById = {};
  probeResponse = probeBody;
  pendingResolvers = [];
  listNodes = NODES;
  deletedIds = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') return json({ nodes: listNodes });
      const deleteMatch = url.match(/^\/api\/v1\/nodes\/([^/]+)$/);
      if (deleteMatch && init?.method === 'DELETE') {
        const id = decodeURIComponent(deleteMatch[1]!);
        deletedIds.push(id);
        listNodes = listNodes.filter((n) => n.id !== id);
        return json({ ok: true });
      }
      if (url === '/api/v1/certs/expiring') return json({ checkedAt: 1_700_000_000, expiringCerts: [] });
      const probeMatch = url.match(/^\/api\/v1\/nodes\/([^/]+)\/probe$/);
      if (probeMatch) {
        const id = decodeURIComponent(probeMatch[1]!);
        probeCalls += 1;
        probeCountsById[id] = (probeCountsById[id] ?? 0) + 1;
        if (probeMode === 'pending') {
          return await new Promise<Response>((resolve) => {
            pendingResolvers.push({ id, resolve });
          });
        }
        if (probeMode === 'fail') {
          return json({ error: { code: 'probe_failed', message: '单节点探测失败' } }, 503);
        }
        const payload = probeResponse();
        const item = payload.nodes.find((n) => n.id === id) ?? {
          id,
          reachable: false,
          route: null,
          via: null,
          error: 'not found',
          lastSeenAt: null,
        };
        return json({ probedAt: payload.probedAt, node: item });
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

async function renderHubs() {
  renderApp('/hubs');
  await screen.findByRole('heading', { name: '节点' });
}

describe('节点列表状态（自动探测，无「未探测」）', () => {
  it('打开列表页即探测一次，且任何时刻都不出现「未探测」', async () => {
    await renderHubs();

    const table = screen.getByRole('table');
    await within(table).findByText('在线');

    expect(probeCalls).toBe(3);
    expect(probeCountsById).toEqual({ 'x86-2': 1, 'dead-node': 1, third: 1 });
    expect(within(table).queryByText('未探测')).toBeNull();
    expect(screen.queryByText('未探测')).toBeNull();
    expect(within(table).getAllByText('在线')).toHaveLength(1);
    expect(within(table).getAllByText('离线')).toHaveLength(2);
  });

  it('探测未返回期间显示「探测中…」，返回后变成在线/离线', async () => {
    probeMode = 'pending';
    await renderHubs();

    const table = await screen.findByRole('table');
    // 探测挂起：三行都应是「探测中…」，绝不能是「未探测」
    await within(table).findAllByText('探测中…');
    expect(within(table).getAllByText('探测中…')).toHaveLength(NODES.length);
    expect(within(table).queryByText('未探测')).toBeNull();

    resolvePendingBatch();

    await within(table).findByText('在线');
    expect(within(table).queryByText('探测中…')).toBeNull();
    expect(within(table).getAllByText('离线')).toHaveLength(2);
  });

  it('探测请求整体失败：落到「未知」并给出错误横幅，仍不出现「未探测」', async () => {
    probeMode = 'fail';
    await renderHubs();

    expect(await screen.findByText('状态探测失败')).toBeTruthy();
    const table = await screen.findByRole('table');
    await within(table).findAllByText('未知');
    expect(within(table).queryByText('未探测')).toBeNull();
  });

  it('列表租约仍是 online 但本次探测未返回：不显示「在线」（防假在线）', async () => {
    // 复现 2026-11-07 真机问题：Agent 已 stop，D1 租约在窗口内 → 列表 status=online，
    // 若信任租约就会显示"在线"，实际节点已经停了。
    listNodes = [
      { ...node('stale', 'stale'), status: 'online', lastSeenAt: Math.floor(Date.now() / 1000) },
    ];
    probeMode = 'pending';
    await renderHubs();

    const table = await screen.findByRole('table');
    await within(table).findAllByText('探测中…');
    expect(within(table).queryByText('在线')).toBeNull();
    expect(within(table).queryByText('未探测')).toBeNull();

    resolvePendingBatch({
      probedAt: 1_700_000_000,
      nodes: [
        { id: 'stale', reachable: false, route: 'direct', via: 'tcp', error: 'connect timeout', lastSeenAt: null },
      ],
    });
    await within(table).findByText('离线');
    expect(within(table).queryByText('在线')).toBeNull();
  });

  it('手动「刷新状态」强制再探一轮（绕过 15s 复用）', async () => {
    await renderHubs();
    const table = screen.getByRole('table');
    await within(table).findByText('在线');
    expect(probeCalls).toBe(3);

    await userEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    await waitFor(() => expect(probeCalls).toBe(6));
  });

  it('失联超过 1 天：标「已失联 N 天」，并提供复用 L3 确认 + 卸载脚本的删除入口', async () => {
    const staleAt = Math.floor(Date.now() / 1000) - 3 * 86_400;
    listNodes = [{ ...node('node-prod-1', 'node-prod-1'), lastSeenAt: staleAt }];
    probeResponse = () => ({
      probedAt: Math.floor(Date.now() / 1000),
      nodes: [
        {
          id: 'node-prod-1',
          reachable: false,
          route: 'direct',
          via: 'tcp',
          error: 'connect timeout',
          lastSeenAt: staleAt,
        },
      ],
    });

    await renderHubs();
    const table = await screen.findByRole('table');
    await within(table).findByText('离线 · 已失联 3 天');
    expect(screen.getByText('1 个节点已失联超过 1 天')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '删除失联节点' }));
    expect(await screen.findByText('删除节点 node-prod-1？')).toBeTruthy();
    // 与行内删除完全一致：L3 输入节点名确认，且仍会生成卸载脚本。
    expect(screen.getByText('删除后自动生成卸载脚本')).toBeTruthy();
  });

  it('探测到离线后按 60s 节奏只对离线节点自动复核（不重探在线节点），恢复在线即停', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderHubs();
      const table = await screen.findByRole('table');
      await within(table).findAllByText('离线');
      expect(probeCountsById).toEqual({ 'x86-2': 1, 'dead-node': 1, third: 1 });

      probeResponse = () => ({
        probedAt: Math.floor(Date.now() / 1000),
        nodes: NODES.map((item) => ({
          id: item.id,
          reachable: true,
          route: 'direct',
          via: 'tcp',
          error: null,
          lastSeenAt: Math.floor(Date.now() / 1000),
        })),
      });

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      await waitFor(() => expect(within(table).queryAllByText('离线')).toHaveLength(0));
      // 关键断言：在线节点 x86-2 保持 1 次，仅 2 个离线节点在 60s 被复核
      expect(probeCountsById).toEqual({ 'x86-2': 1, 'dead-node': 2, third: 2 });

      // 全部在线后不再安排自动复核。
      await act(async () => {
        vi.advanceTimersByTime(600_000);
      });
      expect(probeCountsById).toEqual({ 'x86-2': 1, 'dead-node': 2, third: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('结果 5 分钟内复用：换页与切回前台不重探；过期后重探并保留上次结果', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      probeResponse = () => ({
        probedAt: Math.floor(Date.now() / 1000),
        nodes: NODES.map((item) => ({
          id: item.id,
          reachable: true,
          route: 'direct',
          via: 'tcp',
          error: null,
          lastSeenAt: Math.floor(Date.now() / 1000),
        })),
      });
      const { router } = renderApp('/hubs');
      await waitFor(() => expect(screen.getAllByText('在线').length).toBeGreaterThanOrEqual(3));
      expect(probeCalls).toBe(3);

      await act(async () => {
        vi.advanceTimersByTime(4 * 60_000);
        await router.navigate({ to: '/' });
        await router.navigate({ to: '/hubs' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await screen.findByRole('table');
      expect(probeCalls).toBe(3);

      probeMode = 'pending';
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(probeCalls).toBe(6));
      const table = screen.getByRole('table');
      expect(within(table).getAllByText('在线')).toHaveLength(3);
      expect(within(table).queryByText('探测中…')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('离线节点按 60/120/240 秒复核 3 次后停手，换页不重新计数', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { router } = renderApp('/hubs');
      await waitFor(() => expect(screen.getAllByText('离线')).not.toHaveLength(0));
      for (const [delay, expected] of [
        [60_000, 2],
        [120_000, 3],
        [240_000, 4],
      ] as const) {
        await act(async () => {
          vi.advanceTimersByTime(delay);
        });
        await waitFor(() => expect(probeCountsById['dead-node']).toBe(expected));
      }

      await act(async () => {
        await router.navigate({ to: '/' });
        await router.navigate({ to: '/hubs' });
        vi.advanceTimersByTime(60_000);
      });
      await screen.findByRole('table');
      expect(probeCountsById['dead-node']).toBe(4);
      // 在线节点距首探已超过 5 分钟，换页时重探一次
      expect(probeCountsById['x86-2']).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('多个离线节点支持通过「清理离线节点」抽屉勾选并用 L3 数量确认逐台串行删除（#256）', async () => {
    await renderHubs();
    await screen.findAllByText('离线');

    await userEvent.click(await screen.findByRole('button', { name: '清理离线节点' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('共 2 台离线节点')).toBeTruthy();
    await userEvent.click(within(drawer).getByRole('button', { name: '删除已选（2 台）' }));

    const confirmDialog = await screen.findByRole('dialog');
    const confirmBtn = within(confirmDialog).getByRole('button', { name: '确认删除 2 台节点' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    await userEvent.type(within(confirmDialog).getByPlaceholderText('2'), '2');
    expect(confirmBtn.disabled).toBe(false);
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(deletedIds).toEqual(['dead-node', 'third']);
    });
  });

  it('批量删除离线节点部分失败时正确显示成功 1 台、失败 1 台（#262）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') return json({ nodes: listNodes });
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: 1_700_000_000, expiringCerts: [] });
        const deleteMatch = url.match(/^\/api\/v1\/nodes\/([^/]+)$/);
        if (deleteMatch && init?.method === 'DELETE') {
          const id = decodeURIComponent(deleteMatch[1]!);
          if (id === 'dead-node') {
            listNodes = listNodes.filter((n) => n.id !== id);
            return json({ ok: true });
          }
          return json({ error: { code: 'delete_failed', message: '删除被拒绝' } }, 500);
        }
        const probeMatch = url.match(/^\/api\/v1\/nodes\/([^/]+)\/probe$/);
        if (probeMatch) {
          const id = decodeURIComponent(probeMatch[1]!);
          const hit = probeResponse().nodes.find((n) => n.id === id) ?? probeResponse().nodes[0]!;
          return json({ probedAt: 1_700_000_000, node: hit });
        }
        return json({});
      }),
    );

    await renderHubs();
    await screen.findAllByText('离线');

    await userEvent.click(await screen.findByRole('button', { name: '清理离线节点' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: '删除已选（2 台）' }));
    const confirmDialog = await screen.findByRole('dialog');
    await userEvent.type(within(confirmDialog).getByPlaceholderText('2'), '2');
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '确认删除 2 台节点' }));

    const matches = await screen.findAllByText(/已删除 1 台节点，1 台失败/);
    expect(matches.length).toBe(2);
    expect(screen.queryByText(/已删除 0 台节点/)).toBeNull();
  });
});
