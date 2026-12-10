// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node, NodeOverviewResponse } from '@khc/contracts';
import { HubChannelsProvider, useHubChannelsContext } from '../app/HubChannelsProvider';
import { hydratePersistedQueries, installQueryPersistence } from './queryPersistence';
import { ToastContextProvider } from '../ui';

function makeNode(id: string, status: Node['status'], lastSeenAt: number): Node {
  return {
    id,
    name: `node-${id}`,
    endpoint: `https://${id}.example.com:2053`,
    tunnelEndpoint: null,
    liveEndpoint: null,
    accessMode: 'domain',
    tunnelId: null,
    allowInsecure: false,
    preferredRoute: 'direct',
    status,
    lastSeenAt,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  };
}

function makeOverview(node: Node, reachable: boolean): NodeOverviewResponse {
  return {
    node,
    reachable,
    route: reachable ? 'direct' : null,
    via: reachable ? 'fetch' : null,
    error: reachable ? null : 'timeout',
    state: reachable
      ? {
          host: { hostname: `host-${node.id}`, os: 'Debian 12', kernel: '6.1', uptime: 100 },
          adapters: [],
          ports: [],
        }
      : null,
    mode: {
      nodeId: node.id,
      mode: 'caddy',
      target: 'wg',
      reachable,
      blockers: [],
      warnings: [],
      checkedAt: 100,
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
      accessCert: { daysLeft: 60, tlsState: 'verified' },
      host: null,
      managedServices: [],
      failedUnits: null,
    },
  };
}

describe('issue #226 regressions', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('P1-4: 从持久化恢复的旧 overview 不得被当作实时在线，也不会伪造 lastSeenAt', async () => {
    const oldTs = 1_700_000_123;
    const node = makeNode('h1', 'offline', oldTs);

    const qc1 = new QueryClient();
    const handle = installQueryPersistence(qc1);
    qc1.setQueryData(['auth', 'me'], { user: { name: 'admin' } });
    qc1.setQueryData(['hubs'], [node]);
    qc1.setQueryData(['hubs', 'h1', 'overview'], makeOverview(node, true));
    handle.flush();
    handle.unsubscribe();

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    hydratePersistedQueries(qc2);

    let resolveOverview!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/overview')) {
          return new Promise<Response>((resolve) => {
            resolveOverview = resolve;
          });
        }
        return Promise.resolve(new Response('{}', { status: 503 }));
      }),
    );

    const observed: { canApply: boolean }[] = [];
    function ProbeChild() {
      const { channels } = useHubChannelsContext();
      observed.push({ canApply: channels.canApply });
      return null;
    }

    render(
      <QueryClientProvider client={qc2}>
        <ToastContextProvider value={{ show: vi.fn() }}>
          <HubChannelsProvider hubId="h1">
            <ProbeChild />
          </HubChannelsProvider>
        </ToastContextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(observed.length).toBeGreaterThan(0));
    expect(observed.at(-1)?.canApply).toBe(false);
    const listAfterHydrate = qc2.getQueryData<Node[]>(['hubs']);
    expect(listAfterHydrate?.[0]?.status).toBe('offline');
    expect(listAfterHydrate?.[0]?.lastSeenAt).toBe(oldTs);

    resolveOverview(
      new Response(JSON.stringify(makeOverview({ ...node, status: 'online' }, true)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await waitFor(() => expect(observed.at(-1)?.canApply).toBe(true));
  });
});
