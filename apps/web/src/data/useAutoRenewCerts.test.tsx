// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ExpiringCertSummary } from '@khc/contracts';
import { ToastContextProvider } from '../ui';
import { resetAutoRenewAttemptedForTests, useAutoRenewCerts } from './useAutoRenewCerts';

function Harness({ certs }: { certs: ExpiringCertSummary[] }) {
  useAutoRenewCerts(certs);
  return null;
}

describe('useAutoRenewCerts', () => {
  beforeEach(() => {
    resetAutoRenewAttemptedForTests();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('只对 ≤15 天且 renewable && autoSync 的证书触发一次续期，并在同会话去重', async () => {
    const renewed: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const match = url.match(/\/api\/v1\/certs\/([^/]+)\/renew$/);
        if (match && init?.method === 'POST') {
          renewed.push(decodeURIComponent(match[1]!));
          return new Response(
            JSON.stringify({
              certificate: {
                id: match[1],
                name: 'cert-1',
                domains: ['*.example.com'],
                issuer: 'acme',
                notAfter: Math.floor(Date.now() / 1000) + 90 * 86400,
                sourceNodeId: null,
                createdAt: 1,
                updatedAt: 2,
              },
              syncResults: [
                {
                  nodeId: 'n1',
                  nodeName: 'vm-1',
                  status: 'synced',
                  appliedApps: ['caddy-site'],
                  tlsBound: true,
                  error: null,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const certs: ExpiringCertSummary[] = [
      { id: 'due-ok', name: 'due-ok', daysLeft: 15, nodeId: null, renewable: true, autoSync: true },
      { id: 'due-nosync', name: 'due-nosync', daysLeft: 5, nodeId: null, renewable: true, autoSync: false },
      { id: 'due-self', name: 'due-self', daysLeft: 5, nodeId: null, renewable: false, autoSync: true },
      { id: 'far-ok', name: 'far-ok', daysLeft: 16, nodeId: null, renewable: true, autoSync: true },
    ];

    const toastSpy = { show: vi.fn() };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ToastContextProvider value={toastSpy}>
          <Harness certs={certs} />
        </ToastContextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(renewed).toEqual(['due-ok']));
    await waitFor(() => expect(toastSpy.show).toHaveBeenCalled());

    // 同会话再次渲染同一批临期列表不会重复触发
    rerender(
      <QueryClientProvider client={queryClient}>
        <ToastContextProvider value={toastSpy}>
          <Harness certs={[...certs]} />
        </ToastContextProvider>
      </QueryClientProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(renewed).toEqual(['due-ok']);
  });

  it('enabled=false（非实时拉取的旧缓存）不触发自动续期；且自动续期请求携带 auto:true（#226）', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({
            certificate: {
              id: 'c-fresh',
              name: 'c-fresh',
              domains: ['a.example.com'],
              issuer: 'acme',
              notAfter: Math.floor(Date.now() / 1000) + 90 * 86400,
              sourceNodeId: null,
              createdAt: 1,
              updatedAt: 2,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const certs: ExpiringCertSummary[] = [
      { id: 'c-fresh', name: 'c-fresh', daysLeft: 5, nodeId: null, renewable: true, autoSync: true },
    ];

    function GatedHarness({ enabled }: { enabled: boolean }) {
      useAutoRenewCerts(certs, { enabled });
      return null;
    }

    const toastSpy = { show: vi.fn() };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ToastContextProvider value={toastSpy}>
          <GatedHarness enabled={false} />
        </ToastContextProvider>
      </QueryClientProvider>,
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies).toEqual([]);

    rerender(
      <QueryClientProvider client={queryClient}>
        <ToastContextProvider value={toastSpy}>
          <GatedHarness enabled={true} />
        </ToastContextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(bodies).toEqual(['{"auto":true}']));
  });

  it('续期返回 syncTargets 时按目标节点逐台调用 POST /sync', async () => {
    const syncBodies: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = String(init?.body ?? '');
        if (url.endsWith('/renew')) {
          return new Response(
            JSON.stringify({
              certificate: {
                id: 'c-sync',
                name: 'c-sync',
                domains: ['b.example.com'],
                issuer: 'acme',
                notAfter: Math.floor(Date.now() / 1000) + 90 * 86400,
                sourceNodeId: null,
                createdAt: 1,
                updatedAt: 2,
              },
              syncTargets: [
                { nodeId: 'node-1', nodeName: 'hub-1', apps: ['caddy'], isSourceNode: false, isNodeTls: false },
                { nodeId: 'node-2', nodeName: 'hub-2', apps: ['caddy'], isSourceNode: false, isNodeTls: false },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        syncBodies.push({ url, body });
        return new Response(
          JSON.stringify({
            results: [
              {
                nodeId: JSON.parse(body).nodeId,
                nodeName: 'hub',
                status: 'synced',
                appliedApps: ['caddy-site'],
                tlsBound: false,
                error: null,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const certs: ExpiringCertSummary[] = [
      { id: 'c-sync', name: 'c-sync', daysLeft: 4, nodeId: null, renewable: true, autoSync: true },
    ];
    const toastSpy = { show: vi.fn() };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ToastContextProvider value={toastSpy}>
          <Harness certs={certs} />
        </ToastContextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(toastSpy.show).toHaveBeenCalledWith({
        message: '证书「c-sync」已自动续期并同步到 2 台在线节点',
      }),
    );
    expect(syncBodies).toEqual([
      { url: '/api/v1/certs/c-sync/sync', body: '{"nodeId":"node-1"}' },
      { url: '/api/v1/certs/c-sync/sync', body: '{"nodeId":"node-2"}' },
    ]);
  });
});
