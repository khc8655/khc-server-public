// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp, jsonResponse as json } from '../test/renderApp';

let meStatus = 200;
let nodesStatus = 200;

beforeEach(() => {
  window.scrollTo = vi.fn();
  meStatus = 200;
  nodesStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/auth/me') {
        if (meStatus === 0) throw new TypeError('Failed to fetch');
        if (meStatus !== 200) return json({ error: { code: 'unauthorized', message: '请先登录' } }, meStatus);
        return json({ user: { name: 'admin' } });
      }
      if (url === '/api/v1/auth/login') {
        meStatus = 200;
        return json({ ok: true, user: { name: 'admin' }, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
      }
      if (url === '/api/v1/nodes') {
        if (nodesStatus === 401) return json({ error: { code: 'unauthorized', message: '会话已过期，请重新登录' } }, 401);
        return json({ nodes: [] });
      }
      if (url === '/api/v1/certs/expiring') return json({ checkedAt: 1, expiringCerts: [] });
      if (/^\/api\/v1\/nodes\/[^/]+\/probe$/.test(url)) {
        const id = decodeURIComponent(url.split('/')[4] ?? 'n1');
        return json({
          probedAt: 1,
          node: { id, reachable: true, route: 'direct', via: 'fetch', error: null, lastSeenAt: 1 },
        });
      }
      return json({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderRoute(path: string) {
  return renderApp(path);
}

describe('会话过期回到登录页（S-01）', () => {
  it('首次未登录：跳 /login 带 redirect，但不提示「已过期」', async () => {
    meStatus = 401;
    const { router } = await renderRoute('/settings?tab=certs');
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect((router.state.location.search as { redirect?: string }).redirect).toBe('/settings?tab=certs');
    expect(screen.queryByText('登录已过期')).toBeNull();
  });

  it('已登录后任意请求 401：跳 /login，带原页面 redirect 与「登录已过期」提示', async () => {
    nodesStatus = 401;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { router } = await renderRoute('/settings?tab=certs');
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    const search = router.state.location.search as { redirect?: string; expired?: boolean };
    expect(search.redirect).toBe('/settings?tab=certs');
    expect(search.expired).toBe(true);
    expect(await screen.findByText('登录已过期')).toBeTruthy();
    // 跳转过程中旧页面不能脱离外壳 Provider 渲染（否则 useToast 抛错）。
    const providerErrors = consoleError.mock.calls.filter((call) => String(call[0]).includes('ToastProvider missing'));
    expect(providerErrors).toEqual([]);
    consoleError.mockRestore();
  });

  it('控制面网络故障不当作未登录：留在原页并提示「无法连接控制面」+ 重试', async () => {
    meStatus = 0;
    const { router } = await renderRoute('/hubs');
    expect(await screen.findByText(/无法连接控制面/)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/hubs');
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('登录提交跳转到懒加载 `/` 概览页不触发 ToastProvider missing', async () => {
    meStatus = 401;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { router } = await renderRoute('/login');
    await userEvent.type(await screen.findByLabelText('管理员口令'), 'dev-pass-1234');
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(await screen.findByRole('button', { name: '切换节点：全部节点' })).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 1 })).toBeTruthy();
    const providerErrors = consoleError.mock.calls.filter((call) => String(call[0]).includes('ToastProvider missing'));
    expect(providerErrors).toEqual([]);
    consoleError.mockRestore();
  });
});
