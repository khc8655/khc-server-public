import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  combinePeerUninstallScripts,
  executeDependencyCleanup,
  findOrphanPeerSites,
  findPeerImpactedForwards,
  findPeerImpactedSites,
  findWgImpactedForwards,
  findWgImpactedSites,
  isIpv4InCidr,
  prefetchWgUninstallPeerItems,
  stripCidrHost,
} from './wireguardCleanup';
import type { ForwardConfig } from './forwards';
import { normalizeCaddySite, type CaddyConfig } from './sites';
import type { WgConfig } from './wireguard';

const wgConfig: WgConfig = {
  interface: {
    name: 'wg0',
    address: '10.99.0.1/24',
    listenPort: 51820,
    privateKey: '',
    publicKey: 'PUB',
    mtu: 1420,
    extIface: 'eth0',
    publicEndpoint: 'vpn.example.com:51820',
    postUp: '',
    postDown: '',
  },
  peers: [
    {
      name: 'hk-nat',
      publicKey: 'A'.repeat(43) + '=',
      privateKey: '',
      allowedIps: ['10.99.0.2/32', '10.99.0.20/32'],
      keepalive: 25,
      endpoint: null,
      enabled: true,
    },
    {
      name: 'jp-nat',
      publicKey: 'B'.repeat(43) + '=',
      privateKey: '',
      allowedIps: ['10.99.0.3/32'],
      keepalive: 25,
      endpoint: null,
      enabled: true,
    },
  ],
};

const forwardConfig: ForwardConfig = {
  forwards: [
    {
      name: 'hk-ssh',
      protocol: 'tcp',
      listenHost: '0.0.0.0',
      listenPort: 9000,
      targetHost: '10.99.0.2',
      targetPort: 22,
      enabled: true,
      note: '',
    },
    {
      name: 'hk-alt-disabled',
      protocol: 'udp',
      listenHost: '0.0.0.0',
      listenPort: 9001,
      targetHost: '10.99.0.20',
      targetPort: 5000,
      enabled: false,
      note: '',
    },
    {
      name: 'orphan-wg',
      protocol: 'tcp',
      listenHost: '0.0.0.0',
      listenPort: 9002,
      targetHost: '10.99.0.9',
      targetPort: 8080,
      enabled: true,
      note: '',
    },
    {
      name: 'hub-local',
      protocol: 'tcp',
      listenHost: '0.0.0.0',
      listenPort: 9003,
      targetHost: '10.99.0.1',
      targetPort: 8080,
      enabled: true,
      note: '',
    },
    {
      name: 'external-fwd',
      protocol: 'tcp',
      listenHost: '0.0.0.0',
      listenPort: 9004,
      targetHost: '127.0.0.1',
      targetPort: 3000,
      enabled: true,
      note: '',
    },
  ],
};

const makeSite = (overrides: Record<string, unknown>): CaddyConfig['sites'][number] =>
  normalizeCaddySite({
    name: 'site',
    domain: 'a.example.com',
    domains: ['a.example.com'],
    listenPort: 443,
    kind: 'proxy',
    upstream: '127.0.0.1:8080',
    upstreams: ['127.0.0.1:8080'],
    enabled: true,
    ...overrides,
  })!;

const caddyConfig: CaddyConfig = {
  sites: [
    makeSite({
      name: 'hk-app',
      domains: ['hk.example.com'],
      sourcePeer: 'hk-nat',
      upstream: '10.99.0.2:8080',
      upstreams: ['10.99.0.2:8080'],
    }),
    makeSite({
      name: 'hk-legacy',
      domains: ['legacy.example.com'],
      upstream: '10.99.0.20:3000',
      upstreams: ['10.99.0.20:3000'],
    }),
    makeSite({
      name: 'deleted-peer-app',
      domains: ['gone.example.com'],
      sourcePeer: 'old-peer',
      upstream: '10.99.0.8:8080',
      upstreams: ['10.99.0.8:8080'],
    }),
    makeSite({
      name: 'local-app',
      domains: ['local.example.com'],
      upstream: '127.0.0.1:3000',
      upstreams: ['127.0.0.1:3000'],
    }),
    makeSite({
      name: 'static-site',
      kind: 'static',
      domains: ['static.example.com'],
      upstream: '',
      upstreams: [],
    }),
  ],
};

describe('wireguardCleanup pure matchers', () => {
  it('stripCidrHost 与 isIpv4InCidr 正确识别网段并排除 Hub 自身 IP', () => {
    expect(stripCidrHost('10.99.0.2/32')).toBe('10.99.0.2');
    expect(stripCidrHost('[fd00::2]/128')).toBe('fd00::2');
    expect(isIpv4InCidr('10.99.0.2', '10.99.0.1/24')).toBe(true);
    expect(isIpv4InCidr('10.99.0.1', '10.99.0.1/24')).toBe(false);
    expect(isIpv4InCidr('10.99.0.1', '10.99.0.1/24', { excludeCidrHost: false })).toBe(true);
    expect(isIpv4InCidr('192.168.1.2', '10.99.0.1/24')).toBe(false);
  });

  it('findPeerImpactedForwards 命中该 Peer 全部 IP（含已停用规则）', () => {
    const hits = findPeerImpactedForwards(forwardConfig, wgConfig.peers[0]!);
    expect(hits.map((item) => item.name)).toEqual(['hk-ssh', 'hk-alt-disabled']);
  });

  it('findWgImpactedForwards 命中 Peer 与 WG 网段规则并排除 Hub 自身及外部目标', () => {
    const hits = findWgImpactedForwards(forwardConfig, wgConfig);
    expect(hits.map((item) => item.name)).toEqual(['hk-ssh', 'hk-alt-disabled', 'orphan-wg']);
  });

  it('findPeerImpactedSites 同时命中 sourcePeer 与老站点上游 IP', () => {
    const hits = findPeerImpactedSites(caddyConfig, wgConfig.peers[0]!);
    expect(hits.map((item) => item.name)).toEqual(['hk-app', 'hk-legacy']);
  });

  it('findWgImpactedSites 命中所有依赖 WireGuard 的反代站点', () => {
    const hits = findWgImpactedSites(caddyConfig, wgConfig);
    expect(hits.map((item) => item.name)).toEqual(['hk-app', 'hk-legacy', 'deleted-peer-app']);
  });

  it('findOrphanPeerSites 识别已删除 Peer 站点与 WG 已卸载场景', () => {
    expect(findOrphanPeerSites(caddyConfig, wgConfig, true).map((s) => s.name)).toEqual([
      'deleted-peer-app',
    ]);
    expect(findOrphanPeerSites(caddyConfig, wgConfig, false).map((s) => s.name)).toEqual([
      'hk-app',
      'hk-legacy',
      'deleted-peer-app',
    ]);
    expect(findOrphanPeerSites(caddyConfig, null, null)).toEqual([]);
  });

  it('combinePeerUninstallScripts 合并 host-ops 与 WG 脚本且不因 host-ops 失败阻断 WG 清理', () => {
    const merged = combinePeerUninstallScripts(
      '#!/usr/bin/env bash\nsystemctl stop wg-quick@khc0\n',
      '#!/usr/bin/env bash\nrm -f /etc/khc-host/original-shell\n',
    );
    expect(merged).toContain('1/2 清理主机运维接入');
    expect(merged).toContain('rm -f /etc/khc-host/original-shell');
    expect(merged).toContain('2/2 清理 WireGuard 接口与配置');
    expect(merged).toContain('systemctl stop wg-quick@khc0');
    expect(combinePeerUninstallScripts('wg-only', '')).toBe('wg-only');
    expect(combinePeerUninstallScripts('', 'ops-only')).toBe('ops-only');
  });
});

describe('wireguardCleanup async orchestration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('prefetchWgUninstallPeerItems 对 <=5 个 Peer 分别签发独立短命令，>5 个时延后按需签发', async () => {
    let ticketNo = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/apps/wireguard/peer_uninstall_script')) {
        return new Response(
          JSON.stringify({
            ok: true,
            cards: [{ title: 'Peer 一键卸载脚本', value: '#!/usr/bin/env bash\necho wg-uninstall\n' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/bootstrap')) {
        ticketNo += 1;
        return new Response(
          JSON.stringify({
            ticket: `bt_${ticketNo}`,
            url: `https://panel.example.com/api/v1/bootstrap/bt_${ticketNo}`,
            command: `curl -fsSL 'https://panel.example.com/api/v1/bootstrap/bt_${ticketNo}' | sudo bash`,
            expiresAt: Math.floor(Date.now() / 1000) + 900,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const two = await prefetchWgUninstallPeerItems('hub-1', wgConfig.peers, null);
    expect(two).toHaveLength(2);
    expect(two[0]!.command).toContain('bt_1');
    expect(two[1]!.command).toContain('bt_2');
    expect(two[0]!.command).not.toBe(two[1]!.command);

    const sixPeers = Array.from({ length: 6 }, (_, i) => ({
      ...wgConfig.peers[0]!,
      name: `peer-${i + 1}`,
    }));
    const six = await prefetchWgUninstallPeerItems('hub-1', sixPeers, null);
    expect(six).toHaveLength(6);
    expect(six.every((item) => item.script.includes('wg-uninstall') && item.command === '')).toBe(
      true,
    );
  });

  it('executeDependencyCleanup 按选项同步清理转发、站点与 host-ops', async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (method === 'PUT' && url.includes('/apps/')) {
        const app = url.split('/apps/')[1]!;
        return new Response(
          JSON.stringify({
            app: {
              app,
              schemaVersion: 1,
              config: body?.config ?? {},
              rev: 2,
              appliedRev: 1,
              updatedAt: 1000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const qc = new QueryClient();
    const summary = await executeDependencyCleanup(
      'hub-1',
      qc,
      {
        forwards: [forwardConfig.forwards[0]!],
        sites: [caddyConfig.sites[0]!],
        hostOpsPeerNames: ['hk-nat'],
        forwardConfig,
        caddyConfig,
        hostOpsConfig: {
          peers: {
            'hk-nat': { enabled: true, host: '10.99.0.2', port: 22, user: 'khcops', hostKey: 'ssh-ed25519 AAA' },
            'jp-nat': { enabled: true, host: '10.99.0.3', port: 22, user: 'khcops', hostKey: 'ssh-ed25519 BBB' },
          },
        },
      },
      { deleteForwards: true, siteMode: 'delete', cleanHostOps: true },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.deletedForwards).toBe(1);
    expect(summary.deletedSites).toBe(1);
    expect(summary.disabledSites).toBe(0);
    expect(summary.removedHostOpsPeers).toBe(1);

    const putForward = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/apps/port-forward'));
    expect((putForward?.body as { config: ForwardConfig }).config.forwards.map((f) => f.name)).not.toContain('hk-ssh');
    const putCaddy = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/apps/caddy-site'));
    expect((putCaddy?.body as { config: CaddyConfig }).config.sites.map((s) => s.name)).not.toContain('hk-app');
    const putOps = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/apps/host-ops'));
    expect(Object.keys((putOps?.body as { config: { peers: Record<string, unknown> } }).config.peers)).toEqual(['jp-nat']);
  });
});
