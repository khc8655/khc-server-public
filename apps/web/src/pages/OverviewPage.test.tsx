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
    expect(await screen.findByText('在线节点')).toBeTruthy();
    expect(screen.getByText('clean.example.dev')).toBeTruthy();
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
    expect(screen.getAllByText('探测中…').length).toBeGreaterThan(0);
    expect(container.querySelector('.ui-hub-grid')?.textContent).toContain('探测中…');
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

  it('节点按名称稳定排序、分段筛选与搜索、待办超过 4 条折叠及顶栏切换 4 套配色', async () => {
    window.localStorage.clear();
    delete document.documentElement.dataset.accent;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/certs/expiring') {
          return json({
            checkedAt: NOW,
            expiringCerts: [
              { id: 'c1', name: 'cert-1', daysLeft: 5, nodeId: 'n-ok' },
              { id: 'c2', name: 'cert-2', daysLeft: 6, nodeId: 'n-ok' },
              { id: 'c3', name: 'cert-3', daysLeft: 7, nodeId: 'n-ok' },
            ],
          });
        }
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n-ok',
                name: 'tokyo-healthy',
                endpoint: 'https://tokyo.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'tokyo.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                provider: 'AWS',
                location: '东京',
                status: 'online',
                lastSeenAt: NOW - 5,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n-warn',
                name: 'sg-warn',
                endpoint: 'https://sg.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'sg.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                provider: '腾讯云',
                location: '新加坡',
                status: 'online',
                lastSeenAt: NOW - 8,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n-down',
                name: 'hk-down',
                endpoint: 'http://203.0.113.10:8443',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: null,
                accessMode: 'ip',
                tunnelId: null,
                allowInsecure: true,
                preferredRoute: 'direct',
                provider: 'BGP',
                location: '香港',
                status: 'offline',
                lastSeenAt: NOW - 86400,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          });
        }
        if (url === '/api/v1/nodes/n-ok/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-ok',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: { online: 2, total: 2, issues: [], staticCount: 0, redirectCount: 0 },
                peers: { online: null, total: 0, enabled: false, offline: [], interfaceName: null, listenPort: null },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: 60, tlsState: 'verified' },
              },
            },
          });
        }
        if (url === '/api/v1/nodes/n-warn/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-warn',
              reachable: true,
              route: 'direct',
              via: 'fetch',
              error: null,
              lastSeenAt: NOW,
              projection: {
                apps: {
                  online: 1,
                  total: 2,
                  issues: [{ name: 'api', domain: 'api.sg.example.dev', state: 'down', status: 502 }],
                  staticCount: 0,
                  redirectCount: 0,
                },
                peers: {
                  online: 0,
                  total: 1,
                  enabled: true,
                  offline: ['home-nas'],
                  interfaceName: 'khc0',
                  listenPort: 51820,
                },
                forwards: { total: 0, tcpCount: 0, udpCount: 0 },
                certs: { count: 0, soonestDaysLeft: null, expiring: [] },
                accessCert: { daysLeft: 50, tlsState: 'verified' },
              },
            },
          });
        }
        if (url === '/api/v1/nodes/n-down/probe') {
          return json({
            probedAt: NOW,
            node: {
              id: 'n-down',
              reachable: false,
              route: null,
              via: null,
              error: 'timeout',
              lastSeenAt: NOW - 86400,
            },
          });
        }
        return json({});
      }),
    );

    const { container } = await renderOverview();
    await waitFor(() => {
      const names = Array.from(container.querySelectorAll('.ui-node-card-name')).map((el) => el.textContent);
      // 按名称首字母自然排序：hk-down → sg-warn → tokyo-healthy（不随探活重排）
      expect(names).toEqual(['hk-down', 'sg-warn', 'tokyo-healthy']);
    });

    // 待办超过 4 条时默认折叠 4 条，可点击展开/收起
    const triage = container.querySelector('.ui-triage-strip');
    expect(triage?.className).toContain('ui-triage-strip--danger');
    expect(container.querySelectorAll('.ui-triage-chip').length).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 项' }));
    expect(container.querySelectorAll('.ui-triage-chip').length).toBe(6);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(container.querySelectorAll('.ui-triage-chip').length).toBe(4);

    // 状态分段筛选：需关注 / 离线 / 在线 / 全部
    fireEvent.click(screen.getByRole('button', { name: '需关注 (2)' }));
    expect(Array.from(container.querySelectorAll('.ui-node-card-name')).map((e) => e.textContent)).toEqual([
      'hk-down',
      'sg-warn',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '离线 (1)' }));
    expect(Array.from(container.querySelectorAll('.ui-node-card-name')).map((e) => e.textContent)).toEqual([
      'hk-down',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '在线 (2)' }));
    expect(Array.from(container.querySelectorAll('.ui-node-card-name')).map((e) => e.textContent)).toEqual([
      'sg-warn',
      'tokyo-healthy',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '全部 (3)' }));

    // 搜索框过滤与空态清除筛选
    const searchInput = screen.getByPlaceholderText('搜索节点、地区、域名或 IP…');
    fireEvent.change(searchInput, { target: { value: '东京' } });
    expect(Array.from(container.querySelectorAll('.ui-node-card-name')).map((e) => e.textContent)).toEqual([
      'tokyo-healthy',
    ]);
    fireEvent.change(searchInput, { target: { value: 'not-exist' } });
    expect(screen.getByText('没有匹配的节点')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(container.querySelectorAll('.ui-node-card').length).toBe(3);

    // 顶栏主题配色菜单切换
    const themeBtn = screen.getByRole('button', { name: '主题' });
    fireEvent.click(themeBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '经典灰' }));
    expect(document.documentElement.dataset.accent).toBe('zinc');

    fireEvent.click(themeBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '极光青' }));
    expect(document.documentElement.dataset.accent).toBe('teal');

    fireEvent.click(themeBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '靛蓝' }));
    expect(document.documentElement.dataset.accent).toBe('indigo');
  });

  it('全站节点按名称首字母自然排序，并发探活乱序完成与状态变化不跳动卡片位置（且与导航抽屉同序）', async () => {
    const resolvers: Record<string, (resp: Response) => void> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/auth/me') return json({ authenticated: true, role: 'admin', totpEnabled: false });
        if (url === '/api/v1/certs/expiring') return json({ certs: [] });
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n-z',
                name: 'z-offline',
                endpoint: 'https://z.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'z.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'offline',
                lastSeenAt: NOW - 3600,
                createdAt: 1,
                updatedAt: 2,
              },
              {
                id: 'n-10',
                name: 'aws-10',
                endpoint: 'https://aws10.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'aws10.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 2,
                updatedAt: 2,
              },
              {
                id: 'n-2',
                name: 'aws-2',
                endpoint: 'https://aws2.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'aws2.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 3,
                updatedAt: 2,
              },
              {
                id: 'n-a',
                name: 'Ali',
                endpoint: 'https://ali.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'ali.example.dev',
                accessMode: 'domain',
                tunnelId: null,
                allowInsecure: false,
                preferredRoute: 'direct',
                status: 'online',
                lastSeenAt: NOW - 10,
                createdAt: 4,
                updatedAt: 2,
              },
            ],
          });
        }
        const m = /^\/api\/v1\/nodes\/([^/]+)\/probe$/.exec(url);
        if (m) {
          return new Promise<Response>((resolve) => {
            resolvers[m[1]!] = resolve;
          });
        }
        return json({});
      }),
    );

    const { container } = await renderOverview();
    const expectedOrder = ['Ali', 'aws-2', 'aws-10', 'z-offline'];
    const readCardNames = () =>
      Array.from(container.querySelectorAll('.ui-node-card-name')).map((el) => el.textContent);

    // 探活中：按名称自然排序（不区分大小写，aws-2 在 aws-10 前）
    await waitFor(() => {
      expect(readCardNames()).toEqual(expectedOrder);
      expect(Object.keys(resolvers).length).toBe(4);
    });

    // 导航抽屉里的节点列表与首页卡片严格同序
    fireEvent.click(screen.getByRole('button', { name: '打开导航' }));
    const drawerNames = Array.from(container.querySelectorAll('.ui-navdrawer-name')).map(
      (el) => el.textContent,
    );
    expect(drawerNames).toEqual(expectedOrder);
    fireEvent.click(container.querySelector('.ui-navdrawer-scrim')!);

    // 离线节点先返回（旧逻辑会把它顶到第 1 位），卡片顺序不得跳动
    resolvers['n-z']!(
      json({
        probedAt: NOW,
        node: {
          id: 'n-z',
          reachable: false,
          route: null,
          via: null,
          error: 'timeout',
          lastSeenAt: NOW - 3600,
        },
      }),
    );
    await waitFor(() => {
      expect(screen.getByText('离线 (1)')).toBeTruthy();
    });
    expect(readCardNames()).toEqual(expectedOrder);

    // 其余在线节点乱序返回，顺序依然纹丝不动
    for (const id of ['n-10', 'n-2', 'n-a']) {
      resolvers[id]!(
        json({
          probedAt: NOW,
          node: {
            id,
            reachable: true,
            route: 'direct',
            via: 'fetch',
            error: null,
            lastSeenAt: NOW,
          },
        }),
      );
    }
    await waitFor(() => {
      expect(screen.getByText('在线 (3)')).toBeTruthy();
    });
    expect(readCardNames()).toEqual(expectedOrder);
  });

  it('probe 返回 agentVersion 且落后最新版本时展示「可升级」与「逐台升级全部」（#254）', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/agent/releases') {
          return json({
            releases: [
              {
                version: '0.25.0',
                url: 'https://releases.example.com/khc-agent-0.25.0.tar.gz',
                sha256: 'a'.repeat(64),
              },
            ],
          });
        }
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n1',
                name: 'hk-1',
                endpoint: 'https://hk.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'hk.example.dev',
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
              agentVersion: '0.24.0',
            },
          });
        }
        return json({});
      }),
    );

    await renderOverview();
    expect(await screen.findByText('可升级')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '逐台升级全部' })).toBeTruthy();
    expect(screen.getByText('1 台在线节点可升级到 Agent v0.25.0')).toBeTruthy();
    // 只发一次全局发布清单请求，不对节点额外发 /state 或 /agent 请求
    expect(urls.filter((u) => u === '/api/v1/agent/releases')).toHaveLength(1);
    expect(urls.some((u) => u.endsWith('/state'))).toBe(false);
  });

  it('离开首页（卸载 OverviewPage）后批量升级队列继续运行，顶栏任务中心仍可见', async () => {
    let upgradeCalls = 0;
    let resolveUpgrade!: () => void;
    const upgradePromise = new Promise<void>((resolve) => {
      resolveUpgrade = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/agent/releases') {
          return json({
            releases: [
              {
                version: '0.25.0',
                url: 'https://releases.example.com/khc-agent-0.25.0.tar.gz',
                sha256: 'a'.repeat(64),
              },
            ],
          });
        }
        if (url === '/api/v1/nodes') {
          return json({
            nodes: [
              {
                id: 'n1',
                name: 'hk-1',
                endpoint: 'https://hk.example.dev',
                tunnelEndpoint: null,
                liveEndpoint: null,
                domain: 'hk.example.dev',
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
              agentVersion: upgradeCalls > 0 ? '0.25.0' : '0.24.0',
            },
          });
        }
        if (url === '/api/v1/nodes/n1/agent/upgrade' && init?.method === 'POST') {
          upgradeCalls += 1;
          await upgradePromise;
          return json({ ok: true });
        }
        return json({});
      }),
    );

    const { router } = await renderOverview();
    fireEvent.click(await screen.findByRole('button', { name: '逐台升级全部' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始逐台升级' }));
    await waitFor(() => expect(upgradeCalls).toBe(1));

    // 切到 /hubs（OverviewPage 卸载），任务中心仍展示进行中的批量升级队列
    await router.navigate({ href: '/hubs' });
    expect(await screen.findByRole('button', { name: '任务' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '任务' }));
    expect(await screen.findByText(/逐台升级全部 · v0\.25\.0/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止队列' })).toBeTruthy();

    resolveUpgrade();
  });
});
