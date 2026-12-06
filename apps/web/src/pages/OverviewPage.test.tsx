// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderApp, jsonResponse as json } from '../test/renderApp';
import { PANEL_VERSION_LABEL } from '../version';

const NOW = Math.floor(Date.now() / 1000);

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderOverview() {
  return renderApp('/');
}

describe('OverviewPage（首页概览 · U2）', () => {
  it('零 /certs 请求，并发 GET /nodes + GET /certs/expiring + 按节点 /nodes/:id/probe；展示分诊芯片与动态 KPI', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n1',
                name: 'oracle-x86-2',
                endpoint: 'https://oracle.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'oracle.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n2',
                name: 'down-node',
                endpoint: 'http://203.0.113.8:8443',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: null,
                accessMode: 'ip',
                tunnelId: null,
                allowInsecure: true,
                preferredRoute: 'direct',
                status: 'offline',
                lastSeenAt: NOW - 3 * 86400,
                createdAt: 1,
                updatedAt: 2,
                summary: { mode: 'wg', peers: 1, sites: { total: 2, disabled: 0 }, forwards: 0 },
              },
            ],
          });
        }
        if (url === '/api/v1/certs/expiring') {
          return json({
            checkedAt: NOW,
            expiringCerts: [{ id: 'c1', name: 'wild-cert', daysLeft: 9, nodeId: 'n1' }],
          });
        }
        if (url === '/api/v1/nodes/n1/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n1',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: {
                  online: 1,
                  total: 2,
                  issues: [{ name: 'hermes', domain: 'hermes.example.dev', state: 'warn', status: 502 }],
                  staticCount: 0,
                  redirectCount: 0,
                },
                peers: {
                  online: 1,
                  total: 2,
                  enabled: true,
                  offline: ['office-nas'],
                  interfaceName: 'khc0',
                  listenPort: 51820,
                },
                forwards: { total: 1, tcpCount: 1, udpCount: 0 },
                certs: {
                  count: 1,
                  soonestDaysLeft: 9,
                  expiring: [{ id: 'c1', name: 'wild-cert', daysLeft: 9, nodeId: 'n1' }],
                },
                accessCert: { daysLeft: 63, tlsState: 'verified' },
              },
            },
          });
        }
        if (url === '/api/v1/nodes/n2/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n2',
              reachable: false,
              route: null,
              via: null,
              error: 'timeout',
              lastSeenAt: NOW - 3 * 86400,
              projection: {
                // R3：离线节点即使 D1 有应用/Peer，也不在首页待办里重复报「应用异常/Peer 离线」
                apps: {
                  online: null,
                  total: 2,
                  issues: [],
                  staticCount: 0,
                  redirectCount: 0,
                },
                peers: {
                  online: null,
                  total: 1,
                  enabled: true,
                  offline: [],
                  interfaceName: 'khc0',
                  listenPort: 51820,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: null, tlsState: 'none' },
              },
            },
          });
        }
        return json({});
      }),
    );

    const { container, router } = await renderOverview();
    expect(await screen.findByText(`面板 ${PANEL_VERSION_LABEL}`)).toBeTruthy();
    expect(await screen.findByText('oracle-x86-2 · hermes.example.dev（hermes）')).toBeTruthy();

    // 不请求 /api/v1/certs
    await waitFor(() => {
      expect(calls).toContain('/api/v1/certs/expiring');
      expect(calls).toContain('/api/v1/nodes/n1/probe');
      expect(calls).toContain('/api/v1/nodes/n2/probe');
    });
    expect(calls).not.toContain('/api/v1/certs');

    const triageText = container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(triageText).toContain('down-node');
    expect(triageText).toContain('节点离线');
    expect(triageText).toContain('oracle-x86-2 · hermes.example.dev（hermes）');
    expect(triageText).toContain('HTTP 502');
    expect(triageText).toContain('oracle-x86-2 · office-nas');
    expect(triageText).toContain('wild-cert');
    expect(triageText).not.toContain('down-node ·');

    expect(screen.getByRole('heading', { name: '节点' })).toBeTruthy();

    fireEvent.click(screen.getByText('wild-cert'));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/settings');
      expect(router.state.location.search).toMatchObject({ tab: 'certs', drawer: 'cert:c1' });
    });
  });

  it('R2：无 Peer、无应用、无待办时隐藏对应 KPI 与分诊条', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n1',
                name: 'clean-node',
                endpoint: 'https://clean.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'clean.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'online',
                lastSeenAt: NOW,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          });
        }
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: NOW, expiringCerts: [] });
        if (url === '/api/v1/nodes/n1/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n1',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0 },
                peers: {
                  online: null,
                  total: 0,
                  enabled: false,
                  offline: [],
                  interfaceName: null,
                  listenPort: null,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: null, tlsState: 'verified' },
              },
            },
          });
        }
        return json({});
      }),
    );

    const { container } = await renderOverview();
    expect(await screen.findByText('HTTPS · 证书有效')).toBeTruthy();
    expect(screen.queryByText('应用在线')).toBeNull();
    expect(screen.queryByText('Peer 在线')).toBeNull();
    expect(screen.queryByText('需要处理')).toBeNull();
    expect(container.querySelector('.ui-triage-strip')).toBeNull();
  });

  it('0 节点空态：只显示「添加第一个节点」引导，不显示 0 指标卡', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') return json({ nodes: [] });
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: NOW, expiringCerts: [] });
        return json({});
      }),
    );

    const { container } = await renderOverview();
    expect(await screen.findByText('还没有节点')).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加第一个节点' })).toBeTruthy();
    expect(container.querySelector('.ui-overview-strip')).toBeNull();
  });

  it('异常态：GET /nodes 失败显示重试且不发 probe；单节点 probe 失败显示状态探测失败横幅', async () => {
    const failNodesCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        failNodesCalls.push(url);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') return json({ error: { code: 'E_DB', message: 'db down' } }, 500);
        return json({});
      }),
    );

    await renderOverview();
    expect(await screen.findByText('无法加载节点列表')).toBeTruthy();
    expect(screen.queryByText('状态探测失败')).toBeNull();
    expect(failNodesCalls.some((u) => u.endsWith('/probe'))).toBe(false);

    cleanup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: NOW, expiringCerts: [] });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n-err',
                name: 'err-node',
                endpoint: 'https://err.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'err.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'unknown',
                lastSeenAt: null,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          });
        }
        if (url === '/api/v1/nodes/n-err/probe') {
          return json({ error: { code: 'E_PROBE', message: 'probe down' } }, 502);
        }
        return json({});
      }),
    );

    await renderOverview();
    expect(await screen.findByText('状态探测失败')).toBeTruthy();
    expect(await screen.findByText('未知')).toBeTruthy();
  });

  it('U4 节点到期（≤14 天与已过期，含离线节点）：渲染卡片徽标、黄框与「需要处理」待办', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n-soon',
                name: 'soon-node',
                endpoint: 'https://soon.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'soon.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                expiresAt: '2026-11-26',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n-expired',
                name: 'expired-node',
                endpoint: 'https://expired.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'expired.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                expiresAt: '2026-11-18',
                status: 'offline',
                lastSeenAt: NOW - 86400,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          });
        }
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: NOW, expiringCerts: [] });
        if (url === '/api/v1/nodes/n-soon/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-soon',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: { online: 1, total: 1, issues: [], staticCount: 0, redirectCount: 0 },
                peers: {
                  online: null,
                  total: 0,
                  enabled: false,
                  offline: [],
                  interfaceName: null,
                  listenPort: null,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: 60, tlsState: 'verified' },
                expiresAt: '2026-11-26',
                expiresDaysLeft: 5,
              },
            },
          });
        }
        if (url === '/api/v1/nodes/n-expired/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-expired',
              reachable: false,
              route: null,
              via: null,
              error: 'timeout',
              lastSeenAt: NOW - 86400,
              projection: {
                apps: { online: null, total: 0, issues: [], staticCount: 0, redirectCount: 0 },
                peers: {
                  online: null,
                  total: 0,
                  enabled: false,
                  offline: [],
                  interfaceName: null,
                  listenPort: null,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: null, tlsState: 'unknown' },
                expiresAt: '2026-11-18',
                expiresDaysLeft: -3,
              },
            },
          });
        }
        return json({});
      }),
    );

    const { container } = await renderOverview();
    expect(await screen.findByText('到期剩 5 天')).toBeTruthy();
    expect(screen.getByText('已过期 3 天')).toBeTruthy();
    expect(container.querySelector('.ui-expiry-chip--warn')?.textContent).toBe('到期剩 5 天');
    expect(container.querySelector('.ui-expiry-chip--danger')?.textContent).toBe('已过期 3 天');
    expect(container.querySelectorAll('.ui-node-card--warn').length).toBe(1);
    expect(container.querySelectorAll('.ui-node-card--offline').length).toBe(1);
    const triage = container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(triage).toContain('即将到期');
    expect(triage).toContain('节点到期剩 5 天');
    expect(triage).toContain('节点已过期');
    expect(triage).toContain('节点已过期 3 天');
  });

  it('探测未返回时 KPI 使用中性汇总标签，探测完成后切换为实时在线标签', async () => {
    let resolveProbe: (value: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return Promise.resolve(json({ user: { name: 'admin' } }));
        if (url === '/api/v1/nodes') {
          return Promise.resolve(
            json({
              nodes: [
                {
                  id: 'n1',
                  name: 'node-1',
                  endpoint: 'https://n1.example.com',
                  tunnelEndpoint: null,
                  liveEndpoint: null,
                  accessMode: 'domain',
                  domain: 'n1.example.com',
                  allowInsecure: false,
                  tunnelId: null,
                  tlsCertId: null,
                  preferredRoute: 'direct',
                  status: 'online',
                  lastSeenAt: NOW,
                  createdAt: 1,
                  updatedAt: 2,
                  summary: { mode: 'wg', peers: 1, sites: { total: 2, disabled: 0 }, forwards: 0 },
                },
              ],
            }),
          );
        }
        if (url === '/api/v1/certs/expiring') {
          return Promise.resolve(json({ checkedAt: NOW, expiringCerts: [] }));
        }
        if (url === '/api/v1/nodes/n1/probe') {
          return new Promise<Response>((resolve) => {
            resolveProbe = resolve;
          });
        }
        return Promise.resolve(json({}));
      }),
    );

    const { container } = await renderOverview();
    await screen.findAllByText('node-1');
    const stripBefore = container.querySelector('.ui-overview-strip')?.textContent ?? '';
    expect(stripBefore).toContain('节点');
    expect(stripBefore).toContain('应用');
    expect(stripBefore).toContain('Peer');
    expect(stripBefore).not.toContain('在线节点');
    expect(stripBefore).not.toContain('应用在线');
    expect(stripBefore).not.toContain('Peer 在线');

    resolveProbe(
      json({
        probedAt: NOW,
        node: {
          id: 'n1',
          reachable: true,
          route: 'direct',
          via: 'fetch',
          error: null,
          lastSeenAt: NOW,
          projection: {
            apps: { online: 2, total: 2, issues: [], staticCount: 0, redirectCount: 0 },
            peers: {
              online: 1,
              total: 1,
              enabled: true,
              offline: [],
              interfaceName: 'khc0',
              listenPort: 51820,
            },
            forwards: { total: 0, tcpCount: 0, udpCount: 0 },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
            accessCert: { daysLeft: 60, tlsState: 'verified' },
          },
        },
      }),
    );

    await waitFor(() => {
      const stripAfter = container.querySelector('.ui-overview-strip')?.textContent ?? '';
      expect(stripAfter).toContain('在线节点');
      expect(stripAfter).toContain('应用在线');
      expect(stripAfter).toContain('Peer 在线');
    });
  });

  it('B2：节点展示主机位置，提前 30 天内进入「需要处理」，>30 天展示具体日期且不告警', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n-warn30',
                name: 'warn30-node',
                endpoint: 'https://warn30.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'warn30.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                location: '日本 · 东京',
                expiresAt: '2026-12-25',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n-far',
                name: 'far-node',
                endpoint: 'https://far.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'far.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                location: '新加坡',
                expiresAt: '2027-08-15',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          });
        }
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: NOW, expiringCerts: [] });
        if (url === '/api/v1/nodes/n-warn30/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-warn30',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: { online: 1, total: 1, issues: [], staticCount: 0, redirectCount: 0 },
                peers: {
                  online: null,
                  total: 0,
                  enabled: false,
                  offline: [],
                  interfaceName: null,
                  listenPort: null,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: 60, tlsState: 'verified' },
                expiresAt: '2026-12-25',
                expiresDaysLeft: 20,
              },
            },
          });
        }
        if (url === '/api/v1/nodes/n-far/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-far',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: { online: 1, total: 1, issues: [], staticCount: 0, redirectCount: 0 },
                peers: {
                  online: null,
                  total: 0,
                  enabled: false,
                  offline: [],
                  interfaceName: null,
                  listenPort: null,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: 60, tlsState: 'verified' },
                expiresAt: '2027-08-15',
                expiresDaysLeft: 253,
              },
            },
          });
        }
        return json({});
      }),
    );

    const { container } = await renderOverview();
    expect(await screen.findByText('到期剩 20 天')).toBeTruthy();
    expect(screen.getByText('到期 2027-08-15')).toBeTruthy();
    expect(screen.getByText('日本 · 东京')).toBeTruthy();
    expect(screen.getByText('新加坡')).toBeTruthy();
    expect(container.querySelector('.ui-expiry-chip--warn')?.textContent).toBe('到期剩 20 天');
    expect(container.querySelector('.ui-expiry-chip--neutral')?.textContent).toBe('到期 2027-08-15');
    expect(container.querySelectorAll('.ui-node-card--warn').length).toBe(1);
    const triage = container.querySelector('.ui-triage-strip')?.textContent ?? '';
    expect(triage).toContain('warn30-node');
    expect(triage).toContain('节点到期剩 20 天');
    expect(triage).not.toContain('far-node');
  });

  it('#216 渐进渲染：快节点先行显示在线而不等待慢节点，期间快卡在线、慢卡仍显示探测中', async () => {
    let resolveSlow!: (res: Response) => void;
    const probeCounts = { fast: 0, slow: 0 };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return Promise.resolve(json({ user: { name: 'admin' } }));
        if (url === '/api/v1/certs/expiring') return Promise.resolve(json({ checkedAt: NOW, expiringCerts: [] }));
        if (url === '/api/v1/nodes') {
          return Promise.resolve(
            json({
              nodes: [
                {
                  id: 'fast',
                  name: 'fast-hub',
                  endpoint: 'https://fast.example.dev',
                  tunnelEndpoint: null,
                  liveEndpoint: null,
                  domain: 'fast.example.dev',
                  accessMode: 'domain',
                  tunnelId: null,
                  allowInsecure: false,
                  preferredRoute: 'direct',
                  status: 'unknown',
                  lastSeenAt: NOW - 10,
                  createdAt: 1,
                  updatedAt: 2,
                },
                {
                  id: 'slow',
                  name: 'slow-hub',
                  endpoint: 'https://slow.example.dev',
                  tunnelEndpoint: null,
                  liveEndpoint: null,
                  domain: 'slow.example.dev',
                  accessMode: 'domain',
                  tunnelId: null,
                  allowInsecure: false,
                  preferredRoute: 'direct',
                  status: 'unknown',
                  lastSeenAt: NOW - 30,
                  createdAt: 1,
                  updatedAt: 2,
                },
              ],
            }),
          );
        }
        if (url === '/api/v1/nodes/fast/probe') {
          probeCounts.fast += 1;
          return Promise.resolve(
            json({
              probedAt: NOW,
              node: {
                id: 'fast',
                reachable: true,
                route: 'direct',
                via: 'fetch',
                error: null,
                lastSeenAt: NOW,
                projection: {
                  apps: { online: 1, total: 1, issues: [], staticCount: 0, redirectCount: 0 },
                  peers: { online: null, total: 0, enabled: false, offline: [], interfaceName: null, listenPort: null },
                  forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                  certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                  accessCert: { daysLeft: 60, tlsState: 'verified' },
                },
              },
            }),
          );
        }
        if (url === '/api/v1/nodes/slow/probe') {
          probeCounts.slow += 1;
          return new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Promise.resolve(json({}));
      }),
    );

    const { container } = await renderOverview();
    // fast 先行完成并显示在线，而 slow 仍处于探测中
    expect(await screen.findByText('在线')).toBeTruthy();
    expect(screen.getByText('探测中…')).toBeTruthy();
    expect(container.querySelector('.ui-overview-strip')?.textContent).toContain('在线节点');
    expect(probeCounts).toEqual({ fast: 1, slow: 1 });

    // 慢节点返回离线后独立更新，绝不重探 fast
    resolveSlow(
      json({
        probedAt: NOW + 1,
        node: {
          id: 'slow',
          reachable: false,
          route: null,
          via: null,
          error: 'timeout',
          lastSeenAt: NOW - 30,
        },
      }),
    );
    expect(await screen.findByText('离线')).toBeTruthy();
    expect(screen.queryByText('探测中…')).toBeNull();
    expect(probeCounts).toEqual({ fast: 1, slow: 1 });
  });

  it('#216 渐进期间快节点先报离线而慢节点尚在探测时，顶部 KPI 不误报「全部离线」', async () => {
    let resolveSlow!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return Promise.resolve(json({ user: { name: 'admin' } }));
        if (url === '/api/v1/certs/expiring') return Promise.resolve(json({ checkedAt: NOW, expiringCerts: [] }));
        if (url === '/api/v1/nodes') {
          return Promise.resolve(
            json({
              nodes: [
                {
                  id: 'down-fast',
                  name: 'down-fast',
                  endpoint: 'https://down.example.dev',
                  tunnelEndpoint: null,
                  liveEndpoint: null,
                  domain: 'down.example.dev',
                  accessMode: 'domain',
                  tunnelId: null,
                  allowInsecure: false,
                  preferredRoute: 'direct',
                  status: 'offline',
                  lastSeenAt: NOW - 60,
                  createdAt: 1,
                  updatedAt: 2,
                },
                {
                  id: 'up-slow',
                  name: 'up-slow',
                  endpoint: 'https://up.example.dev',
                  tunnelEndpoint: null,
                  liveEndpoint: null,
                  domain: 'up.example.dev',
                  accessMode: 'domain',
                  tunnelId: null,
                  allowInsecure: false,
                  preferredRoute: 'direct',
                  status: 'unknown',
                  lastSeenAt: NOW - 60,
                  createdAt: 1,
                  updatedAt: 2,
                },
              ],
            }),
          );
        }
        if (url === '/api/v1/nodes/down-fast/probe') {
          return Promise.resolve(
            json({
              probedAt: NOW,
              node: {
                id: 'down-fast',
                reachable: false,
                route: null,
                via: null,
                error: 'timeout',
                lastSeenAt: NOW - 60,
              },
            }),
          );
        }
        if (url === '/api/v1/nodes/up-slow/probe') {
          return new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Promise.resolve(json({}));
      }),
    );

    const { container } = await renderOverview();
    expect(await screen.findByText('离线')).toBeTruthy();
    expect(screen.getByText('探测中…')).toBeTruthy();
    const stripWhileProbing = container.querySelector('.ui-overview-strip')?.textContent ?? '';
    expect(stripWhileProbing).toContain('节点');
    expect(stripWhileProbing).not.toContain('2 个离线');

    resolveSlow(
      json({
        probedAt: NOW + 1,
        node: {
          id: 'up-slow',
          reachable: true,
          route: 'direct',
          via: 'fetch',
          error: null,
          lastSeenAt: NOW + 1,
        },
      }),
    );
    expect(await screen.findByText('在线')).toBeTruthy();
    expect(container.querySelector('.ui-overview-strip')?.textContent).toContain('在线节点');
  });
});
