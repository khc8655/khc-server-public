// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../app/router';
import { zh } from '../i18n/zh';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let nodesFail = true;

beforeEach(() => {
  window.scrollTo = vi.fn();
  nodesFail = true;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      if (url === '/api/v1/nodes') {
        if (nodesFail) return json({ error: { code: 'internal', message: '数据库暂时不可用' } }, 500);
        return json({ nodes: [] });
      }
      if (url === '/api/v1/nodes/probe') return json({ probedAt: 1, nodes: [], expiringCerts: [] });
      return json({});
    }),
  );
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
  return router;
}

describe('加载失败与空态互斥（S-02）', () => {
  it('概览：/nodes 失败只显示 InlineError + 重试，不出现「还没有节点」', async () => {
    await renderRoute('/');
    expect(await screen.findByText(zh.hubs.loadError)).toBeTruthy();
    expect(screen.getByRole('button', { name: zh.common.retry })).toBeTruthy();
    expect(screen.queryByText(zh.overview.noHubs)).toBeNull();
    expect(screen.queryByText(zh.overview.summaryEmpty)).toBeNull();
  });

  it('节点页：/nodes 失败不渲染空表态与「添加第一个」主按钮', async () => {
    await renderRoute('/hubs');
    expect(await screen.findByText(new RegExp(zh.hubs.loadError))).toBeTruthy();
    expect(screen.queryByText(zh.hubs.emptyTitle)).toBeNull();
  });

  it('确认为空（请求成功）时才显示空态', async () => {
    nodesFail = false;
    await renderRoute('/hubs');
    await waitFor(() => expect(screen.getByText(zh.hubs.emptyTitle)).toBeTruthy());
    expect(screen.queryByText(zh.hubs.loadError)).toBeNull();
  });
});
