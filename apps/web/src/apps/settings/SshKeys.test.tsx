// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorNoticeContextProvider, ToastContextProvider } from '../../ui/primitives';
import { SshKeys } from './SshKeys';

const PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@example';
const GENERATED_PRIVATE_KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----\n';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let requests: Array<{ url: string; method: string; body?: string }> = [];
let stored: Array<Record<string, unknown>> = [];
const showToast = vi.fn();
const showError = vi.fn();

function stubApi() {
  requests = [];
  stored = [];
  showToast.mockReset();
  showError.mockReset();
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock'),
    });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  }
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: init?.body ? String(init.body) : undefined });

      if (url === '/api/v1/ssh-keys' && method === 'GET') {
        return json({ sshKeys: stored });
      }
      if (url === '/api/v1/ssh-keys/generate' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
        const key = {
          id: 'sshkey-gen',
          name: body.name,
          publicKey: PUBLIC_KEY,
          fingerprint: 'SHA256:genkey',
          comment: 'khc-panel',
          hasPrivateKey: true,
          createdAt: 1,
          updatedAt: 1,
        };
        stored = [key];
        return json(
          {
            sshKey: key,
            privateKey: GENERATED_PRIVATE_KEY,
            filename: 'oracle-login.pem',
          },
          201,
        );
      }
      if (url === '/api/v1/ssh-keys' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          name: string;
          publicKey?: string;
          privateKey?: string;
        };
        const key = {
          id: 'sshkey-1',
          name: body.name,
          publicKey: body.publicKey || PUBLIC_KEY,
          fingerprint: 'SHA256:abc',
          comment: 'test@example',
          hasPrivateKey: Boolean(body.privateKey),
          createdAt: 1,
          updatedAt: 1,
        };
        stored = [key];
        return json({ sshKey: key }, 201);
      }
      if (url === '/api/v1/ssh-keys/sshkey-gen/private-key' && method === 'GET') {
        return json({
          id: 'sshkey-gen',
          name: 'oracle-login',
          filename: 'oracle-login.pem',
          publicKey: PUBLIC_KEY,
          privateKey: GENERATED_PRIVATE_KEY,
          fingerprint: 'SHA256:genkey',
        });
      }
      if (url === '/api/v1/ssh-keys/sshkey-1' && method === 'DELETE') {
        stored = [];
        return json({ ok: true });
      }
      return json({ error: { code: 'not_found', message: url } }, 404);
    }),
  );
}

function renderKeys() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastContextProvider value={{ show: showToast }}>
        <ErrorNoticeContextProvider value={{ show: showError, showError }}>
          <SshKeys />
        </ErrorNoticeContextProvider>
      </ToastContextProvider>
    </QueryClientProvider>,
  );
}

describe('P4 / ADR-0024 全局 SSH 密钥库', () => {
  beforeEach(stubApi);
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('默认可在线生成 Ed25519 密钥对，展示 .pem 下载与 chmod 600 引导并在列表标为已托管私钥', async () => {
    renderKeys();
    expect(await screen.findByText('还没有 SSH 密钥')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '添加密钥' }));
    await userEvent.type(screen.getByLabelText('名称'), 'oracle-login');
    await userEvent.click(screen.getByRole('button', { name: '生成并保存' }));

    expect(await screen.findByText('密钥对已生成并加密保存')).toBeTruthy();
    expect(screen.getByText(/chmod 600 ~\/Downloads\/oracle-login\.pem/)).toBeTruthy();
    const dlBtn = screen.getByRole('button', { name: '下载私钥（oracle-login.pem）' });
    await userEvent.click(dlBtn);
    expect(URL.createObjectURL).toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: '完成' }));
    expect((await screen.findAllByText('已托管私钥')).length).toBeGreaterThan(0);
    expect(
      requests.filter((r) => r.url === '/api/v1/ssh-keys/generate' && r.method === 'POST'),
    ).toHaveLength(1);
  });

  it('导入仅公钥模式保存后显示「仅公钥」，且行菜单禁用下载私钥', async () => {
    renderKeys();
    expect(await screen.findByText('还没有 SSH 密钥')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '添加密钥' }));
    await userEvent.click(screen.getByRole('button', { name: '导入已有密钥' }));
    await userEvent.type(screen.getByLabelText('名称'), '我的笔记本');
    await userEvent.type(screen.getByLabelText('公钥'), PUBLIC_KEY);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect((await screen.findAllByText('我的笔记本')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('仅公钥')).length).toBeGreaterThan(0);

    const row = (await screen.findAllByText('我的笔记本'))[0]!.closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    const dlItem = (await screen.findByRole('menuitem', { name: '下载私钥' })) as HTMLButtonElement;
    expect(dlItem.disabled).toBe(true);
    expect(dlItem.getAttribute('title')).toBe('该条目仅导入了公钥，未托管私钥');
  });

  it('已托管私钥条目可从行菜单下载 .pem', async () => {
    stored = [
      {
        id: 'sshkey-gen',
        name: 'oracle-login',
        publicKey: PUBLIC_KEY,
        fingerprint: 'SHA256:genkey',
        comment: 'khc-panel',
        hasPrivateKey: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    renderKeys();
    expect((await screen.findAllByText('oracle-login')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('SHA256:genkey')).length).toBeGreaterThan(0);

    const row = (await screen.findAllByText('oracle-login'))[0]!.closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    const dlItem = (await screen.findByRole('menuitem', { name: '下载私钥' })) as HTMLButtonElement;
    expect(dlItem.disabled).toBe(false);
    await userEvent.click(dlItem);

    await waitFor(() => {
      expect(
        requests.filter((r) => r.url === '/api/v1/ssh-keys/sshkey-gen/private-key'),
      ).toHaveLength(1);
    });
    expect(URL.createObjectURL).toHaveBeenCalled();
  });

  it('删除成功后列表自动刷新（不需要手动刷新）', async () => {
    stored = [
      {
        id: 'sshkey-1',
        name: '服务器 A',
        publicKey: PUBLIC_KEY,
        fingerprint: 'SHA256:abc',
        comment: 'test@example',
        hasPrivateKey: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    renderKeys();
    expect((await screen.findAllByText('服务器 A')).length).toBeGreaterThan(0);

    const row = (await screen.findAllByText('服务器 A'))[0]!.closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '删除密钥' }));
    const dialog = await screen.findByRole('dialog');
    // 确认按钮与菜单项同名，取对话框内最后一个（危险操作确认）。
    const confirms = within(dialog).getAllByRole('button', { name: '删除密钥' });
    await userEvent.click(confirms[confirms.length - 1]!);

    await waitFor(() => {
      expect(screen.queryByText('服务器 A')).toBeNull();
    });
    expect(await screen.findByText('还没有 SSH 密钥')).toBeTruthy();
  });
});
