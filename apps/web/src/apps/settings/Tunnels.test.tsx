// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorNoticeContextProvider, ToastContextProvider } from '../../ui/primitives';
import { Tunnels, tunnelSourceLabel } from './Tunnels';

/** ADR-0026：设置页隧道的三种添加方式与删除清理（fetch 打桩，不连 Worker）。 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const baseTunnel = {
  id: 'tn_1',
  name: '东京',
  hostname: 'hub-a.example.com',
  originPort: 8880,
  hasToken: true,
  managed: true,
  cfTunnelId: 'cf-1',
  hasDnsRecord: true,
  credentialId: 'cf_cred',
  createdAt: 1,
  updatedAt: 1,
};

let requests: Array<{ url: string; method: string; body?: unknown }> = [];
let tunnels: Array<Record<string, unknown>> = [];
let capable = true;
const showToast = vi.fn();

function stubApi() {
  requests = [];
  showToast.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });
      if (url === '/api/v1/tunnels' && method === 'GET') return json({ tunnels });
      if (url === '/api/v1/cf-dns/zones') {
        return json({
          zones: [
            { id: 'zone-1', name: 'example.com', accountId: 'cf_cred', accountName: '主凭据', tunnelCapable: capable },
          ],
        });
      }
      if (url === '/api/v1/cf-dns/accounts') {
        return json({
          accounts: [
            {
              id: 'cf_cred',
              name: '主凭据',
              accountName: '主账号',
              hasToken: true,
              enabled: true,
              tunnelCapable: capable,
              zones: [{ id: 'zone-1', name: 'example.com', cfAccountId: 'acc-1' }],
              enabledZoneIds: ['zone-1'],
            },
          ],
        });
      }
      if (url === '/api/v1/tunnels/provision' && method === 'POST') {
        const created = { ...baseTunnel, name: body.name, hostname: `${body.subdomain}.example.com` };
        tunnels = [...tunnels, created];
        return json({ tunnel: created }, 201);
      }
      if (url.startsWith('/api/v1/tunnels/remote')) {
        return json({
          tunnels: [
            {
              cfTunnelId: 'cf-home', cfAccountId: 'acc-1', name: 'home', status: 'healthy',
              hostname: 'home.example.com', originPort: 9000, importable: true, reason: null, imported: false,
            },
            {
              cfTunnelId: 'cf-web', cfAccountId: 'acc-1', name: 'web', status: 'healthy',
              hostname: null, originPort: null, importable: false, reason: '回源不是 http://127.0.0.1 或 localhost', imported: false,
            },
          ],
        });
      }
      if (url === '/api/v1/tunnels/import' && method === 'POST') {
        const created = { ...baseTunnel, id: 'tn_2', name: 'home', hostname: 'home.example.com', hasDnsRecord: false };
        tunnels = [...tunnels, created];
        return json({ tunnel: created }, 201);
      }
      if (url.startsWith('/api/v1/tunnels/tn_1') && method === 'DELETE') {
        tunnels = [];
        return json({ ok: true, cleaned: url.includes('cleanup=1') });
      }
      return json({ ok: false, error: { code: 'not_found', message: url } }, 404);
    }),
  );
}

function renderPage(createSignal = 0, accountId: string | null = 'cf_cred') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (signal: number) => (
    <QueryClientProvider client={client}>
      <ToastContextProvider value={{ show: showToast }}>
        <ErrorNoticeContextProvider value={{ show: vi.fn(), showError: vi.fn() }}>
          <Tunnels accountId={accountId} accountIds={['cf_cred']} createSignal={signal} />
        </ErrorNoticeContextProvider>
      </ToastContextProvider>
    </QueryClientProvider>
  );
  const result = render(view(createSignal));
  return { ...result, openCreate: () => result.rerender(view(createSignal + 1)) };
}

function pick(comboName: RegExp, optionName: RegExp) {
  fireEvent.click(screen.getByRole('combobox', { name: comboName }));
  fireEvent.click(screen.getByRole('option', { name: optionName }));
}

beforeEach(() => {
  tunnels = [];
  capable = true;
  stubApi();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('tunnelSourceLabel', () => {
  it('区分面板新建 / 已导入 / 手工', () => {
    expect(tunnelSourceLabel({ managed: true, hasDnsRecord: true })).toBe('面板新建');
    expect(tunnelSourceLabel({ managed: true, hasDnsRecord: false })).toBe('已导入');
    expect(tunnelSourceLabel({ managed: false, hasDnsRecord: false })).toBe('手工');
  });
});

describe('设置 · 隧道', () => {
  it('有隧道权限：默认「新建隧道」，提交走 /tunnels/provision 且不出现 Token 输入框', async () => {
    const page = renderPage();
    await screen.findByText('还没有隧道配置');
    page.openCreate();
    await screen.findByRole('group', { name: '添加方式' });
    expect(screen.queryByLabelText(/Cloudflare Tunnel Token/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/隧道名称/), { target: { value: '东京' } });
    await waitFor(() => expect(screen.getByRole('combobox', { name: /^域名/ })).toBeTruthy());
    pick(/^域名/, /example\.com · 主凭据/);
    fireEvent.change(screen.getByLabelText(/子域名/), { target: { value: 'hub-a' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(requests.some((r) => r.url === '/api/v1/tunnels/provision')).toBe(true));
    const sent = requests.find((r) => r.url === '/api/v1/tunnels/provision')!.body;
    expect(sent).toEqual({ name: '东京', credentialId: 'cf_cred', zoneId: 'zone-1', subdomain: 'hub-a', originPort: 8880 });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: '隧道已在 Cloudflare 新建' }));
  });

  it('导入：不可导入的远端隧道禁用，选中可导入的提交 /tunnels/import', async () => {
    const page = renderPage();
    await screen.findByText('还没有隧道配置');
    page.openCreate();
    fireEvent.click(await screen.findByRole('button', { name: '从 Cloudflare 导入' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: /选择隧道/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('combobox', { name: /选择隧道/ }));
    expect((screen.getByRole('option', { name: /web/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('option', { name: /home · home\.example\.com/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(requests.some((r) => r.url === '/api/v1/tunnels/import')).toBe(true));
    expect(requests.find((r) => r.url === '/api/v1/tunnels/import')!.body).toEqual({
      credentialId: 'cf_cred',
      cfAccountId: 'acc-1',
      cfTunnelId: 'cf-home',
    });
  });

  it('账号无隧道权限：只能手工填写，出现 Token 输入框与补权限提示', async () => {
    capable = false;
    const page = renderPage();
    await screen.findByText('还没有隧道配置');
    page.openCreate();
    await screen.findByText(/还没有带隧道权限的账号/);
    expect(screen.queryByRole('group', { name: '添加方式' })).toBeNull();
    expect(screen.getByLabelText(/Cloudflare Tunnel Token/)).toBeTruthy();
  });

  it('删除托管隧道：默认勾选清理，请求带 cleanup=1', async () => {
    tunnels = [baseTunnel];
    renderPage();
    const row = (await screen.findAllByText('hub-a.example.com'))[0]!.closest('tr')!;
    expect(within(row).getByText('面板新建')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除隧道' }));
    const dialog = await screen.findByRole('dialog');
    const cleanupBox = within(dialog).getByRole('checkbox', { name: /同时删除 Cloudflare 上的隧道/ });
    expect((cleanupBox as HTMLInputElement).checked).toBe(true);
    const confirms = within(dialog).getAllByRole('button', { name: '删除隧道' });
    fireEvent.click(confirms[confirms.length - 1]!);
    await waitFor(() =>
      expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/v1/tunnels/tn_1?cleanup=1')).toBe(true),
    );
  });
});
