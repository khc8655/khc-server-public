// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { createAppRouter } from '../../app/router';
import { zh } from '../../i18n/zh';

const NOW = Math.floor(Date.now() / 1000);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const node = {
  id: 'tyo-1',
  name: 'tyo-1',
  endpoint: 'https://203.0.113.10:8880',
  tunnelEndpoint: null,
  liveEndpoint: null,
  preferredRoute: 'direct',
  status: 'online',
  lastSeenAt: NOW,
  createdAt: 1,
  updatedAt: 2,
};

const agentState = {
  reachable: true,
  route: 'direct',
  via: 'fetch',
  error: null,
  state: {
    host: { hostname: 'hub-tyo', os: 'Debian 12', kernel: '6.1.0', uptime: 3600 },
    adapters: [
      { name: 'wireguard', version: '1.0.0', status: { installed: true, running: true } },
      { name: 'host-ops', version: '1.0.0', status: {} },
    ],
    ports: [],
    ops: {
      cpu: { usagePercent: 12, load: [0.1, 0.2, 0.3] },
      mem: { total: 1000, used: 400, percent: 40 },
      disks: [{ total: 1000, used: 300, percent: 30 }],
      services: { services: [{ name: 'caddy', state: 'active' }], failedUnits: [] },
      network: {
        listening: {
          count: 5,
          items: [
            { proto: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd' },
            { proto: 'tcp', address: '0.0.0.0', port: 443, process: 'caddy' },
            { proto: 'tcp', address: '127.0.0.1', port: 2019, process: 'caddy' },
            { proto: 'tcp', address: '0.0.0.0', port: 8388, process: 'sing-box' },
            { proto: 'tcp6', address: '::', port: 8880, process: 'python3' },
          ],
        },
      },
    },
  },
};

const wgConfig = {
  app: 'wireguard',
  schemaVersion: 1,
  config: {
    interface: {
      name: 'wg0',
      address: '10.99.0.1/24',
      listenPort: 51820,
      privateKey: '',
      publicKey: 'HUBPUB',
      mtu: 1420,
      extIface: 'eth0',
      publicEndpoint: '',
      postUp: '',
      postDown: '',
    },
    peers: [
      {
        name: 'peer-1',
        publicKey: 'PEERPUB',
        privateKey: '',
        allowedIps: ['10.99.0.2/32'],
        keepalive: 25,
        endpoint: null,
        enabled: true,
      },
    ],
  },
  rev: 1,
  appliedRev: 1,
  updatedAt: NOW,
};

let hostOpsConfig: Record<string, unknown> = { peers: {} };
let hostOpsConfigExists = false;
let taskState: 'done' | 'error' | 'running' = 'done';
let removedManagedKey = false;
let sshAccessPolicyMode = false;
let sshPasswordAuth = true;
let sshPubkeyAuth = true;
let sshZeroLoginKeys = false;
/** 模拟发行版自带单元失败（真机 aws-hui-us 上的 fwupd / apt-daily-upgrade 就是这个形态）。 */
let systemUnitFailed = false;
let userAppServiceIncluded = false;
/** 非 null 时 `svc.catalog` 返回它；null 模拟旧 Agent（回落 svc.list）。 */
let catalogMock: Array<Record<string, unknown>> | null = null;
let requests: { url: string; init?: RequestInit }[] = [];
type LogsErrorsMode = 'data' | 'empty' | 'error' | 'loading';
let logsErrorsMode: LogsErrorsMode = 'data';
let logsErrorsHold: ((response: Response) => void) | null = null;
let versionNft = true;
let versionNftInstallable = false;
let versionNftReason: string | null = null;
let fwShowUnsupported = false;
let fwShowPendingGate = false;
let fwShowResolve: ((response: Response) => void) | null = null;
let fwLiveRuleset: string | null = null;
let fwModeState: 'open' | 'allowlist' = 'open';
let fwClosePublicSshState = false;
let fwSshPortsState: number[] = [22];
let nodeOpenPortsState: Array<{ port: string; proto: 'tcp' | 'udp' | 'both'; note: string }> = [];
/** fw.apply 成功后 fw.show 回读的 pending（模拟服务端回滚计时）；null = 不返回 pending。 */
let fwPendingSecondsLeft: number | null = null;
let fwPendingActive = false;
/** fw.confirm 返回 E_CONFLICT（确认期已过、服务端已回滚）。 */
let fwConfirmConflict = false;
/** 异步任务 error 的错误码（默认受保护规则拦截）。 */
let taskErrorCode = 'E_PROTECTED';
/** /overview 返回节点不可达（离线四态）。 */
let overviewOffline = false;
let tuneErrorMode = false;
let slimServicesMock: Array<{
  id: string;
  unit: string;
  units: string[];
  active: string;
  sub: string;
  enabled: string;
  running: boolean;
  memoryBytes: number | null;
  description: string;
  blocked: boolean;
  blockedReason: string | null;
  canLogs: boolean;
}> = [];
let extraProcessesMock: Array<{
  pid: number;
  ppid: number;
  name: string;
  user: string;
  cpu: number;
  mem: number;
  startTime: number;
  cmdline: string;
}> = [];
let tuneSwapState = {
  active: false,
  managed: false,
  external: false,
  totalBytes: 0,
  usedBytes: 0,
  percent: 0,
  memTotalBytes: 1024 * 1024 * 1024,
  rootFreeBytes: 20 * 1024 * 1024 * 1024,
  swappiness: 60,
  sources: [] as string[],
};
let tuneBbrState = {
  supported: true,
  enabled: false,
  congestionControl: 'cubic',
  qdisc: 'fq_codel',
};
let tuneJournalState = {
  available: true,
  usedBytes: 320 * 1024 * 1024,
  maxUse: null as string | null,
  managed: false,
};
let tuneJournalFreedBytes = 0;
let tuneAptState = {
  available: true,
  cacheBytes: 180 * 1024 * 1024,
};
let lastCallTaskVerb = '';
/** Peer snapshot 是否 root（false 时 Peer 写入口应整体禁用）。 */
let peerSnapshotRoot = true;
let peerSnapshotVersion = '1.4.0';
let peerExpectedVersion = '1.4.0';
let peerSnapshotOldError = false;
let peerUpgradeErrorCode: string | null = null;
let peerSnapshotHostKeyChanged = false;
let peerSnapshotSshDenied = false;
let peerBootstrapEnabled = false;
let peerWgScriptError: { code: string; message: string } | null = null;
let peerProbeVerified: boolean = true;
/** 模拟 Hub 离线（控制面探测不可达 + 节点列表离线）。 */
let hubOffline = false;

const logsErrorsPayload = {
  windowHours: 24,
  count: 2,
  entries: [
    {
      time: NOW - 120,
      priority: '3',
      level: 'err',
      message: 'caddy.service: 连接上游失败 password=[REDACTED]',
    },
    { time: NOW - 300, priority: '2', level: 'crit', message: 'khc-agent: 证书校验失败' },
  ],
  oom: [
    {
      time: NOW - 600,
      priority: '3',
      level: 'oom',
      message: 'Out of memory: Killed process 123 (yes)',
    },
  ],
  oomCount: 1,
};

function logsErrorsCalls(): { url: string; init?: RequestInit }[] {
  return requests.filter((item) => {
    if (!item.url.endsWith('/apps/host-ops/call') || !item.init?.body) return false;
    try {
      const body = JSON.parse(String(item.init.body)) as { params?: { verb?: string } };
      return body.params?.verb === 'logs.errors';
    } catch {
      return false;
    }
  });
}

function hostOpsApp() {
  return {
    app: 'host-ops',
    schemaVersion: 1,
    config: hostOpsConfig,
    rev: 1,
    appliedRev: 1,
    updatedAt: NOW,
  };
}

const emptyOverview = {
  apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
  peers: { enabled: false, online: 0, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
  forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
  certs: { count: 0, soonestDaysLeft: null, expiring: [] },
  accessCert: { daysLeft: null, tlsState: 'none' },
  host: null,
  managedServices: [],
  failedUnits: null,
};

function mockApi() {
  removedManagedKey = false;
  sshAccessPolicyMode = false;
  sshPasswordAuth = true;
  sshPubkeyAuth = true;
  sshZeroLoginKeys = false;
  fwShowPendingGate = false;
  fwShowResolve = null;
  fwLiveRuleset = null;
  hostOpsConfig = { peers: {} };
  hostOpsConfigExists = false;
  taskState = 'done';
  requests = [];
  logsErrorsMode = 'data';
  logsErrorsHold = null;
  tuneErrorMode = false;
  slimServicesMock = [];
  extraProcessesMock = [];
  lastCallTaskVerb = '';
  peerSnapshotRoot = true;
  peerSnapshotVersion = '1.4.0';
  peerExpectedVersion = '1.4.0';
  peerSnapshotOldError = false;
  peerUpgradeErrorCode = null;
  peerSnapshotHostKeyChanged = false;
  peerSnapshotSshDenied = false;
  peerBootstrapEnabled = false;
  peerWgScriptError = null;
  peerProbeVerified = true;
  hubOffline = false;
  tuneSwapState = {
    active: false,
    managed: false,
    external: false,
    totalBytes: 0,
    usedBytes: 0,
    percent: 0,
    memTotalBytes: 1024 * 1024 * 1024,
    rootFreeBytes: 20 * 1024 * 1024 * 1024,
    swappiness: 60,
    sources: [],
  };
  tuneBbrState = {
    supported: true,
    enabled: false,
    congestionControl: 'cubic',
    qdisc: 'fq_codel',
  };
  tuneJournalState = {
    available: true,
    usedBytes: 320 * 1024 * 1024,
    maxUse: null,
    managed: false,
  };
  tuneJournalFreedBytes = 0;
  tuneAptState = {
    available: true,
    cacheBytes: 180 * 1024 * 1024,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.startsWith('/agent/khc-host-signatures.json')) {
        return json({
          version: 1,
          generatedAt: NOW,
          signatures: {
            [peerExpectedVersion]: {
              payload: {
                kind: 'khc-host-script-v1',
                sha256: 'a'.repeat(64),
                version: peerExpectedVersion,
              },
              signature: 'mock-ed25519-sig',
            },
          },
        });
      }
      if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
      const currentNode = {
        ...node,
        ...(hubOffline ? { status: 'offline' as const } : {}),
        openPorts: nodeOpenPortsState,
      };
      if (url === '/api/v1/nodes') return json({ nodes: [currentNode] });
      if (url === '/api/v1/nodes/tyo-1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          openPorts?: Array<{ port: string; proto?: 'tcp' | 'udp' | 'both'; note?: string }>;
        };
        if (Array.isArray(body.openPorts)) {
          nodeOpenPortsState = body.openPorts.map((item) => ({
            port: item.port,
            proto: item.proto ?? 'both',
            note: item.note ?? '',
          }));
        }
        return json({ node: { ...currentNode, openPorts: nodeOpenPortsState } });
      }
      if (url === '/api/v1/nodes/tyo-1') return json({ node: currentNode });
      if (url === '/api/v1/nodes/tyo-1/overview') {
        if (overviewOffline) {
          return json({
            node,
            reachable: false,
            route: null,
            via: null,
            error: 'connect timeout',
            state: null,
            overview: emptyOverview,
          });
        }
        if (hubOffline) {
          return json({ node: currentNode, reachable: false, route: 'direct', via: 'fetch', error: 'timeout', state: null, overview: emptyOverview });
        }
        return json({ node, ...agentState, overview: emptyOverview });
      }
      if (url === '/api/v1/diagnostics/hints') {
        return json({ hintsVersion: '2026-10-29.1', hints: [] });
      }
      if (url === '/api/v1/nodes/tyo-1/diagnostics') {
        return json({
          nodeId: 'tyo-1',
          generatedAt: NOW,
          durationMs: 200,
          hintsVersion: '2026-10-29.1',
          reachable: true,
          route: 'direct',
          via: 'tcp',
          checks: [],
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps') {
        return json({
          apps: [wgConfig, hostOpsApp()],
          adapters: [
            { name: 'wireguard', version: '1.0.0', api: 1 },
            { name: 'host-ops', version: '1.0.0', api: 1 },
          ],
          adaptersError: null,
        });
      }
      if (url === '/api/v1/nodes/tyo-1/apps/wireguard') return json({ app: wgConfig });
      if (url === '/api/v1/nodes/tyo-1/apps/host-ops') {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { config?: Record<string, unknown> };
          hostOpsConfig = body.config ?? {};
          hostOpsConfigExists = true;
          return json({ app: hostOpsApp() });
        }
        if (!hostOpsConfigExists) {
          return json({ error: { code: 'not_found', message: '应用尚未配置' } }, 404);
        }
        return json({ app: hostOpsApp() });
      }
      if (url.endsWith('/apps/host-ops/plan') || url.endsWith('/apps/host-ops/apply')) {
        return json({ ok: true, rev: 1, appliedRev: 1 });
      }
      if (url.startsWith(`/agent/khc-host-${peerExpectedVersion}`)) {
        return peerBootstrapEnabled
          ? new Response(null, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
          : json({ error: { code: 'not_found' } }, 404);
      }
      if (url === '/api/v1/bootstrap') {
        if (!peerBootstrapEnabled) return json({ error: { code: 'not_found' } }, 404);
        return json({
          url: 'https://panel.example.com/api/v1/bootstrap/bt_peer_1234567890abcd',
          command:
            "curl -fsSL 'https://panel.example.com/api/v1/bootstrap/bt_peer_1234567890abcd' | sudo bash",
          expiresAt: NOW + 7200,
        });
      }
      if (url.endsWith('/apps/wireguard/peer_install_script')) {
        if (peerWgScriptError) {
          return json({
            ok: false,
            error: peerWgScriptError,
          });
        }
        return json({
          ok: true,
          peer: 'peer-1',
          result: {
            cards: [
              {
                title: '安装脚本',
                value: '#!/usr/bin/env bash\n# wg-peer-install\necho wg-ok\n',
                copy: true,
              },
            ],
          },
        });
      }
      if (url.endsWith('/apps/host-ops/onboard')) {
        return json({
          ok: true,
          installCommand: 'curl -fsSL https://hub.example/onboard.sh | sudo sh',
          installScript: '#!/usr/bin/env bash\necho host-ops-onboarded\n',
          uninstallCommand: 'curl -fsSL https://hub.example/uninstall.sh | sudo sh',
          uninstallScript: '#!/usr/bin/env bash\necho host-ops-uninstalled\n',
          publicKey: 'ssh-ed25519 HUBKEY',
          fingerprint: 'SHA256:hubkey',
          hubWgIp: '10.8.0.1',
          scriptVersion: '1.4.0',
        });
      }
      if (url.endsWith('/apps/host-ops/probe')) {
        return json({
          ok: true,
          host: '10.99.0.2',
          port: 22,
          verified: peerProbeVerified,
          ...(peerProbeVerified
            ? { verifyError: null, scriptVersion: '1.4.0' }
            : { verifyError: { code: 'E_SSH_DENIED', message: 'Permission denied (publickey).' } }),
          keys: [
            {
              type: 'ssh-ed25519',
              key: 'ssh-ed25519 PEERHOSTKEY',
              fingerprint: 'SHA256:peerfingerprint',
            },
          ],
        });
      }
      if (url.endsWith('/apps/host-ops/hub_pubkey')) {
        return json({ ok: true, publicKey: 'ssh-ed25519 HUBKEY', fingerprint: 'SHA256:hubkey' });
      }
      if (url.endsWith('/apps/host-ops/install_nftables')) {
        return json({ ok: true, taskId: 'task-nft' });
      }
      if (url === '/api/v1/nodes/tyo-1/tasks/task-nft') {
        versionNft = true;
        versionNftInstallable = false;
        versionNftReason = null;
        fwShowUnsupported = false;
        return json({
          ok: true,
          task: {
            id: 'task-nft',
            state: 'done',
            result: { ok: true, installed: true, manager: 'apt-get', nftVersion: 'nftables v1.0.9' },
            error: null,
          },
        });
      }
      if (url.endsWith('/apps/host-ops/call_task')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { verb?: string; params?: Record<string, unknown> };
        };
        lastCallTaskVerb = body.params?.verb ?? '';
        if (lastCallTaskVerb === 'fw.apply' && taskState === 'done' && fwPendingSecondsLeft !== null) {
          fwPendingActive = true;
        }
        if (lastCallTaskVerb === 'tune.swap' && body.params?.params?.action === 'create') {
          const sizeGb = Number(body.params.params.sizeGb ?? 2);
          tuneSwapState = {
            ...tuneSwapState,
            active: true,
            managed: true,
            external: false,
            totalBytes: sizeGb * 1024 * 1024 * 1024,
            swappiness: 10,
            sources: ['/swapfile'],
          };
        } else if (lastCallTaskVerb === 'tune.swap' && body.params?.params?.action === 'remove') {
          tuneSwapState = {
            ...tuneSwapState,
            active: false,
            managed: false,
            external: false,
            totalBytes: 0,
            usedBytes: 0,
            percent: 0,
            swappiness: 10,
            sources: [],
          };
        } else if (lastCallTaskVerb === 'tune.journal-vacuum') {
          const days = Number(body.params?.params?.vacuumDays ?? 0);
          const targetBytes = days >= 2 ? 28 * 1024 * 1024 : 90 * 1024 * 1024;
          tuneJournalFreedBytes = Math.max(0, tuneJournalState.usedBytes - targetBytes);
          tuneJournalState = {
            available: true,
            usedBytes: tuneJournalState.usedBytes - tuneJournalFreedBytes,
            maxUse: '100M',
            managed: true,
          };
        }
        return json({ ok: true, taskId: 'task-1' });
      }
      if (url === '/api/v1/nodes/tyo-1/tasks/task-1') {
        const resultData =
          lastCallTaskVerb === 'tune.swap'
            ? { swap: tuneSwapState }
            : lastCallTaskVerb === 'tune.journal-vacuum'
              ? { freedBytes: tuneJournalFreedBytes, journal: tuneJournalState }
              : { token: 'fw-token-1', rev: 'fw-rev-2', expiresInSeconds: 60 };
        return json({
          ok: true,
          task: {
            id: 'task-1',
            state: taskState,
            result:
              taskState === 'done'
                ? {
                    ok: true,
                    v: '1.7.0',
                    data: resultData,
                  }
                : null,
            error:
              taskState === 'error'
                ? { code: taskErrorCode, message: '规则被保护' }
                : null,
          },
        });
      }
      if (url.endsWith('/apps/host-ops/call')) {
        const body = JSON.parse(String(init?.body)) as {
          params: { target: string; verb: string; params: Record<string, unknown> };
        };
        const verb = body.params.verb;
        if (verb === 'net.listen') {
          return json({
            ok: true,
            v: '1.13.0',
            data: {
              total: 4,
              businessCount: 2,
              hiddenNoiseCount: 2,
              items: [
                {
                  proto: 'tcp',
                  port: 22,
                  address: '*',
                  addresses: ['0.0.0.0', '::'],
                  scope: 'all',
                  pid: 3522,
                  process: 'sshd',
                  user: 'root',
                  cmdline: 'sshd: /usr/sbin/sshd -D',
                  systemNoise: false,
                },
                {
                  proto: 'tcp',
                  port: 9120,
                  address: '0.0.0.0',
                  addresses: ['0.0.0.0'],
                  scope: 'all',
                  pid: 562783,
                  process: 'hermes',
                  user: 'root',
                  cmdline: 'python3 -m hermes --port 9120',
                  systemNoise: false,
                },
                {
                  proto: 'tcp',
                  port: 53,
                  address: '127.0.0.53',
                  addresses: ['127.0.0.53'],
                  scope: 'loopback',
                  pid: 456,
                  process: 'systemd-resolve',
                  user: 'systemd-resolve',
                  cmdline: '/lib/systemd/systemd-resolved',
                  systemNoise: true,
                },
                {
                  proto: 'udp',
                  port: 54355,
                  address: '*',
                  addresses: ['0.0.0.0', '::'],
                  scope: 'all',
                  pid: 237070,
                  process: 'cloudflared',
                  user: 'root',
                  cmdline: '/usr/bin/cloudflared tunnel run',
                  systemNoise: true,
                },
              ],
            },
          });
        }
        if (verb === 'tune.status') {
          if (tuneErrorMode) {
            return json({ ok: false, error: { code: 'E_IO', message: '读取系统调优状态失败' } });
          }
          return json({
            ok: true,
            v: '1.7.0',
            data: {
              swap: tuneSwapState,
              bbr: tuneBbrState,
              journal: tuneJournalState,
              apt: tuneAptState,
            },
          });
        }
        if (verb === 'logs.errors') {
          if (logsErrorsMode === 'loading') {
            return new Promise<Response>((resolve) => {
              logsErrorsHold = resolve;
            });
          }
          if (logsErrorsMode === 'error') {
            return json({ ok: false, error: { code: 'E_JOURNAL', message: 'journalctl 不可用' } });
          }
          if (logsErrorsMode === 'empty') {
            return json({
              ok: true,
              data: { windowHours: 24, count: 0, entries: [], oom: [], oomCount: 0 },
            });
          }
          return json({ ok: true, data: logsErrorsPayload });
        }
        if (verb === 'version') {
          return json({
            ok: true,
            v: '1.6.0',
            data: {
              version: '1.6.0',
              python: '3.11',
              root: true,
              nft: versionNft,
              nftInstallable: versionNftInstallable,
              nftUnavailableReason: versionNftReason,
            },
          });
        }
        if (verb === 'self.upgrade') {
          if (peerUpgradeErrorCode) {
            return json({
              ok: false,
              v: peerSnapshotVersion,
              scriptVersion: peerSnapshotVersion,
              expectedVersion: peerExpectedVersion,
              error: { code: peerUpgradeErrorCode, message: '自检失败：语法或版本校验未通过' },
            });
          }
          const from = peerSnapshotVersion;
          peerSnapshotVersion = peerExpectedVersion;
          peerSnapshotOldError = false;
          return json({
            ok: true,
            v: peerExpectedVersion,
            scriptVersion: peerExpectedVersion,
            expectedVersion: peerExpectedVersion,
            updateRequired: false,
            data: {
              fromVersion: from,
              toVersion: peerExpectedVersion,
              sha256: 'a'.repeat(64),
              alreadyLatest: false,
            },
          });
        }
        if (verb === 'snapshot') {
          if (peerSnapshotSshDenied) {
            return json({
              ok: false,
              error: {
                code: 'E_SSH_DENIED',
                message: 'Permission denied (publickey).',
              },
            });
          }
          if (peerSnapshotHostKeyChanged) {
            return json({
              ok: false,
              error: {
                code: 'E_HOSTKEY_CHANGED',
                message: '主机 SSH 指纹已变更',
              },
            });
          }
          if (peerSnapshotOldError) {
            return json({
              ok: false,
              v: peerSnapshotVersion,
              scriptVersion: peerSnapshotVersion,
              expectedVersion: peerExpectedVersion,
              updateRequired: true,
              error: {
                code: 'E_SCRIPT_OLD',
                message: `Peer 脚本版本 ${peerSnapshotVersion} 低于期望 ${peerExpectedVersion}`,
              },
            });
          }
          return json({
            ok: true,
            v: peerSnapshotVersion,
            scriptVersion: peerSnapshotVersion,
            expectedVersion: peerExpectedVersion,
            data: {
              version: peerSnapshotVersion,
              scriptVersion: peerSnapshotVersion,
              python: '3.11',
              root: peerSnapshotRoot,
              nft: true,
              hostname: 'peer-1',
              uptime: NOW - 100,
              ops: {
                cpu: { usagePercent: 7, load: [0.1, 0.2, 0.3] },
                mem: { total: 1000, used: 400, percent: 40 },
                disks: [{ total: 1000, used: 300, percent: 30 }],
                services: { services: [{ name: 'sshd', state: 'active' }], failedUnits: [] },
              },
              processes: body.params.params.processes
                ? [
                    { pid: 2, ppid: 0, name: 'kthreadd', user: 'root', cpu: 0, mem: 0, startTime: NOW - 100, cmdline: '[kthreadd]' },
                    { pid: 3, ppid: 2, name: 'kworker/0:1', user: 'root', cpu: 0, mem: 0, startTime: NOW - 100, cmdline: '[kworker/0:1]' },
                    { pid: 42, ppid: 1, name: 'nginx', user: 'root', cpu: 1.5, mem: 2, startTime: NOW - 60, cmdline: 'nginx' },
                    { pid: 43, ppid: 1, name: 'php-fpm', user: 'www', cpu: 0.5, mem: 1, startTime: NOW - 30, cmdline: 'php-fpm' },
                    ...extraProcessesMock,
                  ]
                : [],
            },
          });
        }
        if (verb === 'status') {
          return json({
            ok: true,
            v: '1.4.0',
            data: {
              hostname: 'peer-1',
              ops: {
                cpu: { usagePercent: 7, load: [0.1, 0.2, 0.3] },
                mem: { total: 1000, used: 400, percent: 40 },
                disks: [{ total: 1000, used: 300, percent: 30 }],
                services: { services: [{ name: 'sshd', state: 'active' }], failedUnits: [] },
              },
            },
          });
        }
        if (verb === 'fw.show') {
          if (fwShowPendingGate) {
            return new Promise<Response>((resolve) => {
              fwShowResolve = resolve;
            });
          }
          if (fwShowUnsupported) {
            return json({
              ok: false,
              error: { code: 'E_UNSUPPORTED', message: '本机没有 nftables（nft），防火墙功能不可用' },
            });
          }
          return json({
            ok: true,
            data: {
              baseRev: fwPendingActive ? 'fw-rev-2' : 'fw-rev-1',
              pending: fwPendingActive
                ? { token: 'fw-token-1', expiresAt: NOW + 60, secondsLeft: fwPendingSecondsLeft }
                : null,
              mode: fwModeState,
              closePublicSsh: fwClosePublicSshState,
              liveRuleset: fwLiveRuleset,
              sshd: {
                port: fwSshPortsState[0] ?? 22,
                ports: fwSshPortsState,
                pubkeyAuthentication: sshPubkeyAuth,
                passwordAuthentication: sshPasswordAuth,
                permitRootLogin: 'prohibit-password',
                managed: true,
              },
              appPorts: [
                { app: 'caddy-site', proto: 'tcp', port: 443 },
                { app: 'port-forward', proto: 'tcp', port: 9000 },
              ],
              wgInterfaces: ['wg0'],
              wgSubnets: ['10.99.0.0/24'],
              protected: {
                sshPorts: fwSshPortsState,
                wgPorts: [51820],
                fixedPorts: [8880],
              },
              rules: [
                ...fwSshPortsState.map((port) => ({
                  id: `__ssh_${port}`,
                  action: 'allow',
                  proto: 'tcp',
                  port: String(port),
                  source: '0.0.0.0/0',
                  note: 'SSH',
                  locked: true,
                })),
                { id: 'r2', action: 'allow', proto: 'tcp', port: '443', source: '0.0.0.0/0', note: 'web' },
              ],
              otherTables: ['table ip filter { chain INPUT { } }'],
            },
          });
        }
        if (verb === 'fw.apply') {
          return json({ ok: true, data: { token: 'fw-token-1' } });
        }
        if (verb === 'fw.confirm') {
          if (fwConfirmConflict) {
            fwPendingActive = false;
            return json({
              ok: false,
              error: { code: 'E_CONFLICT', message: '没有等待确认的防火墙变更（可能已回滚或已确认）' },
            });
          }
          fwPendingActive = false;
          return json({ ok: true, data: { confirmed: true } });
        }
        if (verb === 'keys.list') {
          if (sshAccessPolicyMode) {
            const reqUser = String(body.params.params.user ?? 'root');
            const loginKeys = sshZeroLoginKeys
              ? []
              : [{ fingerprint: 'SHA256:managed', type: 'ssh-ed25519', comment: 'pc', managed: true }];
            const listKeys =
              reqUser === 'root' && sshZeroLoginKeys
                ? [
                    {
                      fingerprint: 'SHA256:trap',
                      type: 'ssh-rsa',
                      comment: 'oracle-trap',
                      managed: false,
                      restricted: true,
                    },
                  ]
                : [
                    ...loginKeys,
                    {
                      fingerprint: 'SHA256:hub',
                      type: 'ssh-ed25519',
                      comment: 'khc-hub-hub1',
                      managed: true,
                      hubKey: true,
                      restricted: true,
                    },
                  ];
            return json({
              ok: true,
              data: {
                user: reqUser,
                path: reqUser === 'root' ? '/root/.ssh/authorized_keys' : `/home/${reqUser}/.ssh/authorized_keys`,
                loginKeyCount: reqUser === 'root' && sshZeroLoginKeys ? 0 : loginKeys.length,
                defaultLoginUser: sshZeroLoginKeys ? 'ubuntu' : 'root',
                users: [
                  { user: 'root', uid: 0, home: '/root', role: 'login' },
                  { user: 'ubuntu', uid: 1000, home: '/home/ubuntu', role: 'login' },
                  { user: 'khcops', uid: 999, home: '/home/khcops', role: 'channel' },
                ],
                sshd: {
                  port: 2222,
                  ports: [2222],
                  pubkeyAuthentication: sshPubkeyAuth,
                  passwordAuthentication: sshPasswordAuth,
                  permitRootLogin: sshZeroLoginKeys ? 'no' : 'prohibit-password',
                  managed: true,
                },
                keys: listKeys,
              },
            });
          }
          return json({
            ok: true,
            data: {
              keys: [
                ...(removedManagedKey
                  ? []
                  : [{ fingerprint: 'SHA256:managed', type: 'ssh-ed25519', comment: 'pc', managed: true }]),
                { fingerprint: 'SHA256:hub', type: 'ssh-ed25519', comment: 'khc-hub-hub1', managed: true, hubKey: true },
              ],
            },
          });
        }
        if (verb === 'ssh.set-auth') {
          sshPasswordAuth = Boolean(body.params.params.passwordAuthentication);
          sshPubkeyAuth = true;
          return json({
            ok: true,
            data: {
              sshd: {
                port: 2222,
                ports: [2222],
                pubkeyAuthentication: sshPubkeyAuth,
                passwordAuthentication: sshPasswordAuth,
                permitRootLogin: 'prohibit-password',
                managed: true,
              },
            },
          });
        }
        if (verb === 'keys.remove') {
          if (body.params.params.fingerprint === 'SHA256:managed') removedManagedKey = true;
          return json({ ok: true, data: { removed: true } });
        }
        if (verb === 'keys.add') {
          return json({ ok: true, data: {} });
        }
        // 本文件的既有用例覆盖旧 Agent 的回落列表；服务目录见 serviceCatalog.test.tsx。
        if (verb === 'svc.catalog') {
          if (catalogMock) {
            return json({ ok: true, data: { services: catalogMock, count: catalogMock.length } });
          }
          return json({ ok: false, error: { code: 'E_BAD_REQUEST', message: '不支持的动词: svc.catalog' } });
        }
        if (verb === 'svc.list') {
          const baseServices = [
            { unit: 'caddy.service', load: 'loaded', active: 'active', sub: 'running', description: 'Caddy' },
            { unit: 'ssh.service', load: 'loaded', active: 'active', sub: 'running', description: 'OpenBSD Secure Shell server' },
            { unit: 'khc-r3-driver.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'KHC R3 driver' },
            ...(systemUnitFailed
              ? [{ unit: 'fwupd.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Firmware update daemon' }]
              : []),
            ...(userAppServiceIncluded
              ? [{ unit: 'khc-magpie-default.service', load: 'loaded', active: 'active', sub: 'running', description: 'magpie gateway', scope: 'user', user: 'khc-app-magpie' }]
              : []),
          ];
          return json({
            ok: true,
            data: {
              services: baseServices,
              count: baseServices.length,
            },
          });
        }
        if (verb === 'svc.logs') {
          return json({
            ok: true,
            data: { unit: String(body.params.params.unit), lines: ['2026-11-02T00:00:00+00:00 host caddy[881]: serving'], count: 1 },
          });
        }
        if (verb === 'vendor.list' && catalogMock) {
          return json({
            ok: true,
            data: {
              components: [
                {
                  id: 'aliyun-security',
                  running: true,
                  units: [{ unit: 'aegis.service', active: 'active', enabled: 'enabled' }],
                  processes: ['AliYunDun'],
                  canDisable: false,
                  canEnable: false,
                  uninstallMethod: null,
                  uninstallTargets: [],
                  uninstallBlockedReason: '请在阿里云云安全中心控制台卸载',
                },
                {
                  id: 'tencent-tat',
                  running: true,
                  units: [{ unit: 'tat_agent.service', active: 'active', enabled: 'enabled' }],
                  processes: [],
                  canDisable: true,
                  canEnable: false,
                  uninstallMethod: null,
                  uninstallTargets: [],
                  uninstallBlockedReason: '节点上没有厂商的卸载途径，只能停用',
                },
                {
                  id: 'aws-ssm',
                  running: true,
                  units: [{ unit: 'snap.amazon-ssm-agent.amazon-ssm-agent.service', active: 'active', enabled: 'enabled' }],
                  processes: [],
                  canDisable: true,
                  canEnable: false,
                  uninstallMethod: 'snap',
                  uninstallTargets: ['amazon-ssm-agent'],
                },
              ],
            },
          });
        }
        if (verb === 'pkg.status') {
          return json({
            ok: true,
            data: {
              unit: String(body.params.params.unit),
              package: 'caddy',
              supported: true,
              installed: '2.11.4',
              candidate: '2.11.9',
              upgradable: true,
              hasRepo: true,
              canAddRepo: false,
            },
          });
        }
        if (verb === 'svc.start' && String(body.params.params.unit) === 'mariadb.service') {
          return json({ ok: false, error: { code: 'E_INVALID', message: '启动失败: Job for mariadb.service failed' } });
        }
        if (verb === 'svc.start') {
          return json({ ok: true, data: { unit: String(body.params.params.unit), started: true, active: true } });
        }
        if (verb === 'svc.stop') {
          return json({ ok: true, data: { unit: String(body.params.params.unit), stopped: true, active: false } });
        }
        if (verb === 'svc.restart' && catalogMock && body.params.params.unit === 'khc-agent.service') {
          return json({
            ok: true,
            data: { unit: 'khc-agent.service', restarted: true, active: true, delayed: true, note: 'Agent 将在 2 秒后重启' },
          });
        }
        if (verb === 'svc.restart') {
          return json({
            ok: true,
            data: { unit: String(body.params.params.unit), restarted: true, active: true },
          });
        }
        if (verb === 'svc.reset-failed') {
          return json({
            ok: true,
            data: { unit: String(body.params.params.unit), reset: true, stillFailed: false },
          });
        }
        if (verb === 'svc.slim-list') {
          return json({
            ok: true,
            v: '1.8.0',
            data: { services: slimServicesMock, count: slimServicesMock.length },
          });
        }
        if (verb === 'svc.disable' || verb === 'svc.enable') {
          const unit = String(body.params.params.unit);
          const enable = verb === 'svc.enable';
          slimServicesMock = slimServicesMock.map((item) =>
            item.unit === unit || item.id === unit
              ? {
                  ...item,
                  active: enable ? 'active' : 'inactive',
                  sub: enable ? 'running' : 'dead',
                  enabled: enable ? 'enabled' : 'disabled',
                  running: enable,
                }
              : item,
          );
          const matched = slimServicesMock.find((item) => item.unit === unit || item.id === unit);
          return json({
            ok: true,
            v: '1.8.0',
            data: { id: matched?.id ?? unit, unit, enabled: enable, running: enable, service: matched ?? null },
          });
        }
        return json({ ok: false, error: { code: 'E_BAD_REQUEST', message: 'unknown verb' } });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  removedManagedKey = false;
  systemUnitFailed = false;
  userAppServiceIncluded = false;
  catalogMock = null;
  versionNft = true;
  versionNftInstallable = false;
  versionNftReason = null;
  fwShowUnsupported = false;
  fwModeState = 'open';
  fwClosePublicSshState = false;
  fwSshPortsState = [22];
  nodeOpenPortsState = [];
  fwPendingSecondsLeft = null;
  fwPendingActive = false;
  fwConfirmConflict = false;
  taskErrorCode = 'E_PROTECTED';
  overviewOffline = false;
  mockApi();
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
}

/** fw.apply 走注册表 L2：点「应用」后在页面级确认框里核对变更摘要再下发（#06）。 */
async function confirmFirewallApply(user: { click: (element: Element) => Promise<void> } = userEvent) {
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('将防火墙变更下发到 tyo-1？')).toBeTruthy();
  await user.click(within(dialog).getByRole('button', { name: '立即生效' }));
}

/** 打开防火墙编辑抽屉，追加一条端口为 port 的规则并保存为草稿。 */
async function saveDraftWithPort(port: string, user: { click: (element: Element) => Promise<void>; type: (element: Element, text: string) => Promise<void> } = userEvent) {
  await user.click(screen.getByRole('button', { name: '编辑' }));
  const drawer = await screen.findByRole('dialog');
  await user.click(within(drawer).getByRole('button', { name: '添加规则' }));
  const portInputs = within(drawer).getAllByLabelText('端口');
  await user.type(portInputs[portInputs.length - 1] as HTMLElement, port);
  await user.click(within(drawer).getByRole('button', { name: '保存' }));
}

describe('主机运维页（左目录 + 健康卡 + 分段工作区卡 + 唯一抽屉）', () => {
  it('服务段实时列出 running/failed 单元，日志进抽屉、重启 L2 确认、受保护单元禁用', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    // 本文件首个用例带冷启动，回落路径又是两次顺序请求（catalog → list），CI 上会超过默认 1s。
    expect(await screen.findAllByText('caddy.service', undefined, { timeout: 5000 })).toBeTruthy();
    // 健康卡 5 格：连接状态在页头，不再重复占一格
    expect(screen.queryByText('Agent 连接')).toBeNull();
    await waitFor(() => expect(document.querySelectorAll('.ui-statusbar-tile').length).toBe(5));
    expect(screen.getByText(/^CPU/)).toBeTruthy();

    const caddyRow = (await screen.findAllByText('caddy.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!caddyRow) throw new Error('missing caddy row');

    // 日志：页面级唯一抽屉展示 journalctl 尾读
    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '日志' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/caddy\[881\]: serving/)).toBeTruthy();
    const closeButton = within(dialog).getAllByRole('button', { name: '关闭' }).at(0);
    if (!closeButton) throw new Error('missing close button');
    await userEvent.click(closeButton);

    // 重启：L2 确认后调用 svc.restart
    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '重启' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText('重启服务 caddy.service？')).toBeTruthy();
    await userEvent.click(within(confirm).getByRole('button', { name: '重启' }));
    await waitFor(() => expect(screen.getAllByText(/已重启 caddy\.service/).length).toBeGreaterThan(0));

    // 受保护单元（ssh）在行内禁用并给出原因
    const sshRow = (await screen.findAllByText('ssh.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!sshRow) throw new Error('missing ssh row');
    await userEvent.click(within(sshRow).getByRole('button', { name: '更多操作' }));
    const sshRestart = await screen.findByRole('menuitem', { name: '重启' });
    expect((sshRestart as HTMLButtonElement).disabled).toBe(true);
    expect(sshRestart.getAttribute('title')).toBe('该服务受保护，不允许从面板操作');
  });

  it('系统自带单元失败：行仍列出并给说明，但不冒充面板待处理', async () => {
    // 真机 aws-hui-us：fwupd / fwupd-refresh / apt-daily-upgrade 常驻 failed。
    // 面板修不了它们，所以只解释一句、不摆红色告警（口径见 serviceStatus.ts）。
    systemUnitFailed = true;
    await renderRoute('/hubs/tyo-1/ops');
    const row = (await screen.findAllByText('fwupd.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!row) throw new Error('missing fwupd row');
    expect(
      await screen.findByText(/另有 1 个系统自带单元处于失败状态/),
    ).toBeTruthy();
  });

  it('失败单元可清除失败状态：L2 确认后调用 svc.reset-failed 并成功提示', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    const failedRow = (await screen.findAllByText('khc-r3-driver.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!failedRow) throw new Error('missing failed row');

    await userEvent.click(within(failedRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '清除失败状态' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText('清除 khc-r3-driver.service 的失败状态？')).toBeTruthy();
    // 确认框必须说清「只清标记、不修服务」，否则用户会以为问题解决了
    expect(within(confirm).getByText(/不会启动服务、也不会改配置/)).toBeTruthy();
    await userEvent.click(within(confirm).getByRole('button', { name: '清除失败状态' }));
    await waitFor(() =>
      expect(screen.getAllByText(/已清除 khc-r3-driver\.service 的失败状态/).length).toBeGreaterThan(0),
    );
  });

  it('非失败单元上「清除失败状态」禁用并说明原因（点了也没意义）', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    const caddyRow = (await screen.findAllByText('caddy.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!caddyRow) throw new Error('missing caddy row');

    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));
    const item = await screen.findByRole('menuitem', { name: '清除失败状态' });
    expect((item as HTMLButtonElement).disabled).toBe(true);
    expect(item.getAttribute('title')).toBe('这个单元当前不是失败状态，无需清除');
  });

  it('托管应用用户级服务（systemd --user）列出并在日志与重启时透传 user', async () => {
    userAppServiceIncluded = true;
    await renderRoute('/hubs/tyo-1/ops');
    const magpieRow = (await screen.findAllByText('khc-magpie-default.service'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!magpieRow) throw new Error('missing magpie row');

    // 日志：携带 user = khc-app-magpie
    await userEvent.click(within(magpieRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '日志' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/serving/)).toBeTruthy();
    const closeButton = within(dialog).getAllByRole('button', { name: '关闭' }).at(0);
    if (!closeButton) throw new Error('missing close button');
    await userEvent.click(closeButton);

    // 重启：L2 确认后携带 user = khc-app-magpie
    await userEvent.click(within(magpieRow).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '重启' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: '重启' }));
    await waitFor(() => expect(screen.getAllByText(/已重启 khc-magpie-default\.service/).length).toBeGreaterThan(0));

    const svcCalls = requests
      .filter((req) => req.url.endsWith('/apps/host-ops/call') && req.init?.body)
      .map((req) => JSON.parse(String(req.init!.body)) as { params: { verb: string; params: Record<string, unknown> } });
    const magpieLogs = svcCalls.find((c) => c.params.verb === 'svc.logs' && c.params.params.unit === 'khc-magpie-default.service');
    const magpieRestart = svcCalls.find((c) => c.params.verb === 'svc.restart' && c.params.params.unit === 'khc-magpie-default.service');
    expect(magpieLogs?.params.params).toMatchObject({ unit: 'khc-magpie-default.service', user: 'khc-app-magpie', lines: 200 });
    expect(magpieRestart?.params.params).toEqual({ unit: 'khc-magpie-default.service', user: 'khc-app-magpie' });
  });

  it('状态带 CPU 下钻进程段，行点击在唯一抽屉展示详情（无二级弹窗）', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^CPU/ }));
    expect((await screen.findAllByText('nginx')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('php-fpm').length).toBeGreaterThan(0);

    const row = (await screen.findAllByText('nginx'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!row) throw new Error('missing process row');
    await userEvent.click(row);

    expect(await screen.findByText('nginx（PID 42）')).toBeTruthy();
    const dialog = await screen.findByRole('dialog');
    const closeButtons = within(dialog).getAllByRole('button', { name: '关闭' });
    await userEvent.click(closeButtons[0] as HTMLElement);
    expect(await waitFor(() => screen.queryByRole('dialog'))).toBeNull();
  });

  it('防火墙：编辑抽屉保存草稿后应用，进入 60 秒确认并支持确认连接', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    expect(await screen.findByText('web')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: '添加规则' }));
    const portInputs = within(drawer).getAllByLabelText('端口');
    await userEvent.type(portInputs[portInputs.length - 1] as HTMLElement, '8080');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('有未生效的规则修改')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '立即生效' }));
    await confirmFirewallApply();
    expect(await screen.findByText(/请在 \d+ 秒内确认连接/)).toBeTruthy();
    expect(requests.some((item) => item.url.endsWith('/apps/host-ops/call_task'))).toBe(true);
    expect(requests.some((item) => item.url.includes('/tasks/task-1'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '确认连接' }));
    expect((await screen.findAllByText('已确认，规则已保留')).length).toBeGreaterThan(0);
  });

  it('进程分段默认隐藏系统进程，切换显示全部同步真实隐藏数', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^CPU/ }));
    expect(await screen.findByText('已隐藏 2 个系统进程')).toBeTruthy();
    // 抓取上限要大于展示上限：否则业务视图会被内核线程挤空（2026-11-20 走查）。
    const snapshot = requests.find((item) =>
      String(item.init?.body ?? '').includes('"verb":"snapshot"'),
    );
    const sent = JSON.parse(String(snapshot?.init?.body)) as {
      params: { params: { processes: boolean; limit: number } };
    };
    expect(sent.params.params.processes).toBe(true);
    expect(sent.params.params.limit).toBe(200);
    expect(screen.queryByText('[kthreadd]')).toBeNull();

    await userEvent.click(screen.getByText('显示全部'));
    expect(await screen.findByText('已显示全部进程（其中 2 个系统进程）')).toBeTruthy();
    expect(await screen.findByText('[kthreadd]')).toBeTruthy();
  });

  it('进程抽屉只读：没有结束进程入口', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^CPU/ }));
    const cmd = (await screen.findAllByText('nginx'))[0] as HTMLElement;
    const row = cmd.closest('tr');
    if (!row) throw new Error('missing process row');
    expect(within(row).queryByRole('button', { name: '更多操作' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '结束进程' })).toBeNull();
  });

  it('异步任务 error 显示映射错误', async () => {
    taskState = 'error';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: '添加规则' }));
    const portInputs = within(drawer).getAllByLabelText('端口');
    await userEvent.type(portInputs[portInputs.length - 1] as HTMLElement, '8081');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await userEvent.click(await screen.findByRole('button', { name: '立即生效' }));
    await confirmFirewallApply();
    expect(await screen.findByText('该操作被保护规则拦截。')).toBeTruthy();
    // 受保护规则拦截：重试必然再失败，不给「重试」；草稿仍保留。
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.getByText('有未生效的规则修改')).toBeTruthy();
  });

  it('任务超时显示错误并停止轮询', async () => {
    taskState = 'running';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    try {
      await renderRoute('/hubs/tyo-1/ops');
      await user.click(await screen.findByRole('button', { name: '防火墙' }));
      await screen.findByText('web');
      await user.click(screen.getByRole('button', { name: '编辑' }));
      const drawer = await screen.findByRole('dialog');
      await user.click(within(drawer).getByRole('button', { name: '添加规则' }));
      const portInputs = within(drawer).getAllByLabelText('端口');
      await user.type(portInputs[portInputs.length - 1] as HTMLElement, '8082');
      await user.click(screen.getByRole('button', { name: '保存' }));
      await user.click(await screen.findByRole('button', { name: '立即生效' }));
      await confirmFirewallApply(user);
      // 执行中显示已耗时与任务 ID（#07）
      expect(await screen.findByText(/执行中 · 已 \d+ 秒 · 任务 task-1/)).toBeTruthy();

      await vi.advanceTimersByTimeAsync(121_000);
      // 超时 ≠ 失败：提示结果未知、勿重复提交；只给「刷新查看结果」，不给会重复下发的「重试」（#07）
      expect(
        await screen.findByText('任务仍在执行或状态未知，请稍后刷新查看结果，勿重复提交。'),
      ).toBeTruthy();
      expect(screen.getByText(/任务 ID：task-1/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
      expect(screen.getByRole('button', { name: '刷新查看结果' })).toBeTruthy();
      const taskPolls = requests.filter((item) => item.url.includes('/tasks/task-1'));
      expect(taskPolls.length).toBeGreaterThan(1);
      expect(taskPolls.length).toBeLessThan(130);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SSH 访问段：添加表单进抽屉，Hub 运维公钥受保护', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));
    expect((await screen.findAllByText('SHA256:managed')).length).toBeGreaterThan(0);

    const hubRow = (await screen.findAllByText(/Hub 运维公钥不可移除|SHA256:hub/))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!hubRow) throw new Error('missing hub key row');
    await userEvent.click(within(hubRow).getByRole('button', { name: '更多操作' }));
    const remove = await screen.findByRole('menuitem', { name: '移除公钥' });
    expect((remove as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: '添加公钥' }));
    expect(await screen.findByText('只接受公钥文本；私钥不要粘贴到面板。')).toBeTruthy();
  });

  it('SSH 访问段：移除成功后列表立即刷新（不需要手动重载）', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));
    expect((await screen.findAllByText('SHA256:managed')).length).toBeGreaterThan(0);

    const row = (await screen.findAllByText('SHA256:managed'))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!row) throw new Error('missing managed key row');
    await userEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '移除公钥' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '移除' }));

    await waitFor(() => expect(screen.queryByText('SHA256:managed')).toBeNull());
    expect(screen.getAllByText('SHA256:hub').length).toBeGreaterThan(0);
  });

  it('SSH 访问段：多系统账号、受限公钥不计入可登录公钥，无可用公钥时禁用关闭密码登录', async () => {
    sshAccessPolicyMode = true;
    sshZeroLoginKeys = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));

    expect(await screen.findByText('SSH 登录策略')).toBeTruthy();
    expect((await screen.findAllByText(/受限命令 · 不可登录/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/检测到 ubuntu 更适合作为登录账号/)).toBeTruthy();

    const disableBtn = screen.getByRole('button', { name: '关闭密码登录' }) as HTMLButtonElement;
    expect(disableBtn.disabled).toBe(true);
    expect(disableBtn.getAttribute('title')).toContain('没有可用的登录公钥');

    await userEvent.click(screen.getByRole('button', { name: 'ubuntu' }));
    await waitFor(() => expect(hostOpsCalls('keys.list', 'self').length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText('当前管理：/home/ubuntu/.ssh/authorized_keys（用户 ubuntu）')).toBeTruthy();
  });

  it('SSH 访问段：有可用公钥时支持 L2 确认关闭密码登录并刷新策略卡', async () => {
    sshAccessPolicyMode = true;
    sshZeroLoginKeys = false;
    sshPasswordAuth = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));

    expect(await screen.findByText(/ssh -i ~\/\.ssh\/<私钥\.pem> -p 2222 root@/)).toBeTruthy();
    const disableBtn = screen.getByRole('button', { name: '关闭密码登录' }) as HTMLButtonElement;
    expect(disableBtn.disabled).toBe(false);
    await userEvent.click(disableBtn);

    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '关闭密码登录' }));
    await waitFor(() => expect(hostOpsCalls('ssh.set-auth', 'self')).toHaveLength(1));
    expect(hostOpsCalls('ssh.set-auth', 'self')[0]?.params).toEqual({
      passwordAuthentication: false,
      user: 'root',
    });
    expect(await screen.findByText('已关闭（仅密钥）')).toBeTruthy();
  });
});

const LOGS_SECTION_TITLE = '近 24 小时日志错误';

function expectFiveSegments() {
  const group = screen.getByRole('navigation', { name: '主机运维' });
  // 7 个分段 + 常驻的「诊断检查」
  expect(within(group).getAllByRole('button')).toHaveLength(8);
  expect(within(group).getByRole('button', { name: /^诊断检查/ })).toBeTruthy();
  expect(within(group).queryByRole('button', { name: '日志错误' })).toBeNull();
  expect(screen.queryByRole('button', { name: '日志错误' })).toBeNull();
}

describe('服务分段内的系统错误折叠区（批次 2 修正：5 个分段不变、展开才调用、四态、390）', () => {
  it('5 个分段不变；打开运维页不读取系统错误，展开折叠区才请求一次且不轮询', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await screen.findByRole('navigation', { name: '主机运维' });
    expectFiveSegments();
    expect(logsErrorsCalls()).toHaveLength(0);
    expect(screen.queryByText(/最近 24 小时 · 2 条错误/)).toBeNull();

    await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
    expect(await screen.findByText(/最近 24 小时 · 2 条错误 · 1 条 OOM/)).toBeTruthy();
    expectFiveSegments();
    expect(logsErrorsCalls()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(logsErrorsCalls()).toHaveLength(1);
  });

  it('有数据：条数、级别、时间、脱敏后文本同表展示，不显示凭据', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
    expect(
      (await screen.findAllByText('caddy.service: 连接上游失败 password=[REDACTED]')).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/最近 24 小时 · 2 条错误 · 1 条 OOM/)).toBeTruthy();
    expect(screen.getAllByText('错误').length).toBeGreaterThan(0);
    expect(screen.getAllByText('严重').length).toBeGreaterThan(0);
    expect(screen.getAllByText('OOM').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/分钟前/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/hunter2/)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expectFiveSegments();
  });

  it('空态：无错误与 OOM 时显示空态说明', async () => {
    logsErrorsMode = 'empty';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
    expect(await screen.findByText('近 24 小时没有日志错误')).toBeTruthy();
    expect(screen.getByText(/最近 24 小时 · 0 条错误 · 0 条 OOM/)).toBeTruthy();
  });

  it('错误态：动词失败显示 InlineError 与重试，不残留数据', async () => {
    logsErrorsMode = 'error';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
    expect(await screen.findByText('操作失败，请稍后重试。')).toBeTruthy();
    expect(screen.queryByText('caddy.service: 连接上游失败 password=[REDACTED]')).toBeNull();
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(retry).toBeTruthy();
    expect(logsErrorsCalls()).toHaveLength(1);
    await userEvent.click(retry);
    await waitFor(() => expect(logsErrorsCalls()).toHaveLength(2));
  });

  it('加载态：请求未返回时显示骨架，返回后显示数据', async () => {
    logsErrorsMode = 'loading';
    await renderRoute('/hubs/tyo-1/ops');
    await screen.findByRole('navigation', { name: '主机运维' });
    await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
    await waitFor(() =>
      expect(
        document.querySelectorAll('.ui-advanced-body .ui-skeleton').length,
      ).toBeGreaterThan(0),
    );
    logsErrorsHold?.(json({ ok: true, data: logsErrorsPayload }));
    expect(
      (await screen.findAllByText('caddy.service: 连接上游失败 password=[REDACTED]')).length,
    ).toBeGreaterThan(0);
  });

  it('390 宽：级别与时间并入名称列第二段，不丢项也不开新抽屉', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    window.dispatchEvent(new Event('resize'));
    try {
      await renderRoute('/hubs/tyo-1/ops');
      await userEvent.click(await screen.findByRole('button', { name: LOGS_SECTION_TITLE }));
      expect(
        (await screen.findAllByText('caddy.service: 连接上游失败 password=[REDACTED]')).length,
      ).toBeGreaterThan(0);
      const narrow = document.querySelector('.ui-advanced-body .ui-list-meta-narrow');
      expect(narrow?.textContent).toContain('错误');
      expect(narrow?.textContent).toContain(':');
      expect(screen.queryByRole('dialog')).toBeNull();
      expectFiveSegments();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });
});

function onboardPeer() {
  hostOpsConfig = {
    peers: {
      'peer-1': { enabled: true, host: '10.99.0.2', port: 22, user: 'khcops', hostKey: 'ssh-ed25519 PEERHOSTKEY' },
    },
  };
  hostOpsConfigExists = true;
}

function hostOpsCalls(verb: string, target?: string): { verb: string; target: string; params: Record<string, unknown> }[] {
  return requests
    .filter((item) => /\/apps\/host-ops\/call(_task)?$/.test(item.url) && item.init?.body)
    .map((item) => {
      const body = JSON.parse(String(item.init?.body)) as {
        params?: { target?: string; verb?: string; params?: Record<string, unknown> };
      };
      return {
        verb: body.params?.verb ?? '',
        target: body.params?.target ?? '',
        params: body.params?.params ?? {},
      };
    })
    .filter((call) => call.verb === verb && (target === undefined || call.target === target));
}

async function openPeerOps() {
  await renderRoute('/hubs/tyo-1/wireguard?drawer=peer:peer-1');
  await userEvent.click(await screen.findByRole('tab', { name: '运维' }));
}

function rowOf(text: string): HTMLTableRowElement {
  const row = screen
    .getAllByText(text)
    .map((element) => element.closest('tr'))
    .find((element): element is HTMLTableRowElement => element !== null);
  if (!row) throw new Error(`missing row ${text}`);
  return row;
}

describe('Peer 运维（内网穿透页 Peer 抽屉「运维」标签）', () => {
  it('Peer 运维标签打开即生成一条接入命令，点击检查连接自动 TOFU 确认并进入状态面板', async () => {
    await openPeerOps();

    expect(await screen.findByText('接入主机运维')).toBeTruthy();
    expect(await screen.findByText(/host-ops-onboarded/)).toBeTruthy();
    expect(document.querySelectorAll('.ui-step-running')).toHaveLength(0);
    expect(screen.queryByRole('checkbox', { name: /同时安装/ })).toBeNull();
    expect(requests.some((item) => item.url.endsWith('/apps/host-ops/hub_pubkey'))).toBe(false);
    expect(
      requests.some(
        (item) => item.url.endsWith('/apps/host-ops') && item.init?.method === 'PUT',
      ),
    ).toBe(false);

    // 若 Peer 尚未执行完命令（verified=false），绝不把主机密钥写入 D1
    peerProbeVerified = false;
    await userEvent.click(screen.getByRole('button', { name: '已执行，立即检查' }));
    expect(await screen.findByText(/公钥被拒/)).toBeTruthy();
    expect(screen.getByText(/尚未检测到 Peer 接入完成/)).toBeTruthy();
    expect(
      requests.some(
        (item) => item.url.endsWith('/apps/host-ops') && item.init?.method === 'PUT',
      ),
    ).toBe(false);

    // 执行完成后点检查连接 -> probe(verify=true) 通过后直接保存 hostKey 并切入运维面板（无二次核对指纹卡片）
    peerProbeVerified = true;
    await userEvent.click(screen.getByRole('button', { name: '已执行，立即检查' }));
    expect(screen.queryByText('核对主机密钥指纹')).toBeNull();
    expect(await screen.findByRole('button', { name: '刷新' })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText(/7%/).length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: '进程' })).toBeTruthy();
    // 接入成功后只自动拉一次状态（不因 onboarded 翻转 + 手动调用而双发）
    expect(hostOpsCalls('snapshot', 'peer-1').filter((call) => !call.params.processes)).toHaveLength(1);
  });

  it('关掉抽屉再重开仍保留已生成命令（不重复调用 bootstrap），点重新生成才刷新', async () => {
    peerBootstrapEnabled = true;
    await openPeerOps();
    expect(await screen.findByText(/bootstrap\/bt_peer_/)).toBeTruthy();
    expect(requests.filter((r) => r.url === '/api/v1/bootstrap')).toHaveLength(2);

    // 关闭抽屉后重新打开同一 Peer 的运维页，复用缓存的接入命令
    const closeBtns = within(screen.getByRole('dialog')).getAllByRole('button', { name: '关闭' });
    await userEvent.click(closeBtns[closeBtns.length - 1]!);
    await waitFor(() => expect(screen.queryByText('接入主机运维')).toBeNull());
    await userEvent.click(screen.getAllByText('peer-1')[0]!);
    await userEvent.click(await screen.findByRole('tab', { name: '运维' }));
    expect(await screen.findByText(/bootstrap\/bt_peer_/)).toBeTruthy();
    expect(requests.filter((r) => r.url === '/api/v1/bootstrap')).toHaveLength(2);

    // 显式点击「重新生成」才会再次签发新链接
    await userEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await waitFor(() =>
      expect(requests.filter((r) => r.url === '/api/v1/bootstrap')).toHaveLength(4),
    );
  });

  it('已接入：四段渲染，不出现防火墙/定时任务/服务精简；打开只拉一次状态，顶部唯一刷新重拉状态与当前分段', async () => {
    onboardPeer();
    await openPeerOps();

    await waitFor(() => expect(screen.getAllByText(/7%/).length).toBeGreaterThan(0));
    for (const name of ['服务', '进程', '清理与优化', 'SSH 访问']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: '防火墙' })).toBeNull();
    expect(screen.queryByRole('button', { name: '定时任务' })).toBeNull();
    expect(screen.queryByRole('button', { name: '可精简系统服务' })).toBeNull();
    expect(screen.getByText(/脚本 1\.4\.0 · 状态更新于/)).toBeTruthy();
    // 只有一个「刷新」（分段自带刷新隐藏）
    expect(await screen.findAllByText('caddy.service')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '刷新' })).toHaveLength(1);
    expect(hostOpsCalls('snapshot', 'peer-1')).toHaveLength(1);
    expect(hostOpsCalls('svc.list', 'peer-1')).toHaveLength(1);
    expect(hostOpsCalls('svc.slim-list')).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(hostOpsCalls('snapshot', 'peer-1')).toHaveLength(2));
    await waitFor(() => expect(hostOpsCalls('svc.list', 'peer-1')).toHaveLength(2));

    // 服务：只有日志 + 重启（无清除失败状态）；重启在抽屉内原地确认，不叠 Dialog
    const caddyRow = rowOf('caddy.service');
    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));
    expect(screen.queryByRole('menuitem', { name: '清除失败状态' })).toBeNull();
    await userEvent.click(await screen.findByRole('menuitem', { name: '重启' }));
    const confirm = await screen.findByRole('group', { name: '重启服务 caddy.service？' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.click(within(confirm).getByRole('button', { name: '重启' }));
    await waitFor(() => expect(hostOpsCalls('svc.restart', 'peer-1')).toHaveLength(1));
    // 写后按 target 失效服务清单 + 刷新 Peer 状态带
    await waitFor(() => expect(hostOpsCalls('svc.list', 'peer-1')).toHaveLength(3));
    await waitFor(() => expect(hostOpsCalls('snapshot', 'peer-1')).toHaveLength(3));
  });

  it('进程段只取内存前 10，点行在叠加抽屉看只读详情（无结束进程）', async () => {
    onboardPeer();
    await openPeerOps();
    await userEvent.click(await screen.findByRole('button', { name: '进程' }));
    expect(await screen.findByText('内存占用前 10 个进程 · 只读，点行查看详情')).toBeTruthy();
    const calls = hostOpsCalls('snapshot', 'peer-1').filter((call) => call.params.processes);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ processes: true, sort: 'mem', limit: 10 });
    expect(screen.queryByRole('button', { name: '按 CPU' })).toBeNull();

    await userEvent.click((await screen.findAllByText('php-fpm'))[0]!);
    const detail = await screen.findByRole('dialog', { name: /php-fpm（PID 43）/ });
    expect(within(detail).getByText('进程列表只读，面板不提供结束进程操作。')).toBeTruthy();
    expect(within(detail).getAllByText('php-fpm').length).toBeGreaterThan(1);
    expect(within(detail).queryByRole('button', { name: /结束/ })).toBeNull();
  });

  it('清理与优化：Swap 开启在抽屉内 L2 确认后才执行（target = Peer）', async () => {
    onboardPeer();
    await openPeerOps();
    await userEvent.click(await screen.findByRole('button', { name: '清理与优化' }));
    await screen.findAllByText('Swap 交换空间');
    await userEvent.click(screen.getAllByText('Swap 交换空间')[0]!);
    await userEvent.click(await screen.findByRole('button', { name: '开启 2G Swap' }));
    const confirm = await screen.findByRole('group', { name: '开启 2G Swap？' });
    expect(hostOpsCalls('tune.swap')).toHaveLength(0);
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    await userEvent.click(within(confirm).getByRole('button', { name: '开启 2G Swap' }));
    await waitFor(() => expect(hostOpsCalls('tune.swap', 'peer-1')).toHaveLength(1));
  });

  it('SSH 访问：默认管理 root 并支持切换运维通道，添加后按 Peer target 刷新公钥列表', async () => {
    onboardPeer();
    await openPeerOps();
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));
    expect((await screen.findAllByText('SHA256:managed')).length).toBeGreaterThan(0);
    expect(screen.getByText('当前管理：/root/.ssh/authorized_keys（用户 root）')).toBeTruthy();
    expect(hostOpsCalls('keys.list', 'peer-1')).toHaveLength(1);
    expect(hostOpsCalls('keys.list', 'peer-1')[0]?.params).toEqual({ user: 'root' });

    await userEvent.click(screen.getByRole('button', { name: '添加公钥' }));
    expect(screen.getByText('将写入用户 root 的 /root/.ssh/authorized_keys')).toBeTruthy();
    const field = await screen.findByLabelText('公钥');
    await userEvent.type(field, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPeer peer@pc');
    const buttons = screen.getAllByRole('button', { name: '添加公钥' });
    await userEvent.click(buttons[buttons.length - 1]!);
    await waitFor(() => expect(hostOpsCalls('keys.add', 'peer-1')).toHaveLength(1));
    expect(hostOpsCalls('keys.add', 'peer-1')[0]?.params).toMatchObject({ user: 'root' });
    await waitFor(() => expect(hostOpsCalls('keys.list', 'peer-1')).toHaveLength(2));

    await userEvent.click(screen.getByRole('button', { name: 'khcops（运维通道）' }));
    await waitFor(() => expect(hostOpsCalls('keys.list', 'peer-1')).toHaveLength(3));
    expect(hostOpsCalls('keys.list', 'peer-1')[2]?.params).toEqual({ user: 'khcops' });
    expect(await screen.findByText('当前管理：~khcops/.ssh/authorized_keys（用户 khcops）')).toBeTruthy();
  });

  it('Peer 抽屉 SSH 访问：关闭密码登录在抽屉内原地 L2 确认（不叠二级 Dialog）', async () => {
    sshAccessPolicyMode = true;
    sshZeroLoginKeys = false;
    sshPasswordAuth = true;
    onboardPeer();
    await openPeerOps();
    await userEvent.click(await screen.findByRole('button', { name: 'SSH 访问' }));

    expect(await screen.findByText(/ssh -i ~\/\.ssh\/<私钥\.pem> -p 2222 root@10\.99\.0\.2/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '关闭密码登录' }));

    const confirm = await screen.findByRole('group', { name: '关闭密码登录（仅允许公钥连接）？' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.click(within(confirm).getByRole('button', { name: '关闭密码登录' }));
    await waitFor(() => expect(hostOpsCalls('ssh.set-auth', 'peer-1')).toHaveLength(1));
    expect(await screen.findByText('已关闭（仅密钥）')).toBeTruthy();
  });

  it('无 root 权限时四段写按钮全部禁用并给出原因，读查询照常', async () => {
    onboardPeer();
    peerSnapshotRoot = false;
    await openPeerOps();
    expect(await screen.findByText('该主机没有管理员权限，仅可查看。')).toBeTruthy();

    await screen.findAllByText('caddy.service');
    const caddyRow = rowOf('caddy.service');
    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));
    const restart = await screen.findByRole('menuitem', { name: '重启' });
    expect((restart as HTMLButtonElement).disabled).toBe(true);
    expect(restart.getAttribute('title')).toBe('该主机没有管理员权限，仅可查看。');
    // 再点一次「更多操作」收起菜单（Esc 会连同 Peer 抽屉一起关掉）
    await userEvent.click(within(caddyRow).getByRole('button', { name: '更多操作' }));

    await userEvent.click(screen.getByRole('button', { name: '清理与优化' }));
    const enable2g = await screen.findByRole('button', { name: '开启 2G' });
    expect((enable2g as HTMLButtonElement).disabled).toBe(true);
    expect(enable2g.getAttribute('title')).toBe('该主机没有管理员权限，仅可查看。');

    await userEvent.click(screen.getByRole('button', { name: 'SSH 访问' }));
    const add = await screen.findByRole('button', { name: '添加公钥' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
  });

  it('Hub 离线时写入口与刷新禁用并显示原因，不发起 host-ops 请求', async () => {
    onboardPeer();
    hubOffline = true;
    await openPeerOps();
    const banners = await screen.findAllByText('节点离线，暂时不能执行该操作');
    expect(banners.length).toBeGreaterThan(0);
    const refresh = screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'SSH 访问' }));
    const add = screen.getByRole('button', { name: '添加公钥' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.getAttribute('title')).toBe('节点离线，暂时不能执行该操作');
    expect(hostOpsCalls('snapshot', 'peer-1')).toHaveLength(0);
  });

  it('存量旧脚本 (< 1.10.0)：只展示手动更新引导，不提供会失败的一键升级按钮', async () => {
    onboardPeer();
    peerSnapshotVersion = '1.9.0';
    peerExpectedVersion = '1.10.0';
    peerSnapshotOldError = true;
    await openPeerOps();

    expect(await screen.findByText('脚本版本过旧，请重新执行接入命令更新')).toBeTruthy();
    expect(
      screen.getByText(
        '当前版本 1.9.0 早于 1.10.0，请最后在终端执行一次更新命令升至 1.10.0；后续版本即可在面板一键升级。',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '一键升级脚本' })).toBeNull();
    expect(screen.getByRole('button', { name: '获取更新命令' })).toBeTruthy();
  });

  it('新版脚本 (>= 1.10.0)：抽屉内原地 L2 确认一键升级，成功后自动刷新并恢复状态', async () => {
    onboardPeer();
    peerSnapshotVersion = '1.10.0';
    peerExpectedVersion = '1.11.0';
    peerSnapshotOldError = true;
    await openPeerOps();

    const upgradeBtn = await screen.findByRole('button', { name: '一键升级脚本' });
    expect(screen.getByRole('button', { name: '手动命令' })).toBeTruthy();
    await userEvent.click(upgradeBtn);

    const confirm = await screen.findByRole('group', { name: '将 Peer peer-1 的运维脚本升级至 1.11.0？' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(hostOpsCalls('self.upgrade', 'peer-1')).toHaveLength(0);

    await userEvent.click(within(confirm).getByRole('button', { name: '确认升级' }));
    await waitFor(() => expect(hostOpsCalls('self.upgrade', 'peer-1')).toHaveLength(1));
    expect(
      requests.some((item) => item.url.startsWith('/agent/khc-host-signatures.json?v=1.11.0')),
    ).toBe(true);
    await waitFor(() => expect(screen.getAllByText(/7%/).length).toBeGreaterThan(0));
    expect(screen.queryByText('脚本版本过旧，请重新执行接入命令更新')).toBeNull();
    expect(screen.getByText(/脚本 1\.11\.0 · 状态更新于/)).toBeTruthy();
  });

  it('一键升级失败时保留原地中文错误并允许点击「手动命令」兜底', async () => {
    onboardPeer();
    peerSnapshotVersion = '1.10.0';
    peerExpectedVersion = '1.11.0';
    peerSnapshotOldError = true;
    peerUpgradeErrorCode = 'E_SELF_TEST_FAILED';
    await openPeerOps();

    await userEvent.click(await screen.findByRole('button', { name: '一键升级脚本' }));
    const confirm = await screen.findByRole('group', { name: '将 Peer peer-1 的运维脚本升级至 1.11.0？' });
    await userEvent.click(within(confirm).getByRole('button', { name: '确认升级' }));

    expect(
      await within(confirm).findByText('新脚本在主机本机自检未通过，已拦截升级并保留原脚本。'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '手动命令' }));
    expect(await screen.findByText(/onboard\.sh/)).toBeTruthy();
  });

  it('一行接入命令闭环：自动附带 WireGuard 安装与 khc-host 接入脚本并支持 E_HOSTKEY_CHANGED 重新接入', async () => {
    peerBootstrapEnabled = true;
    onboardPeer();
    peerSnapshotHostKeyChanged = true;
    await openPeerOps();

    // 1) E_HOSTKEY_CHANGED 报错横幅直接提供「重新接入」出口，点击即自动生成组合脚本
    const reOnboardBtn = await screen.findByRole('button', { name: '重新接入' });
    await userEvent.click(reOnboardBtn);

    expect(await screen.findByText('重新接入主机运维')).toBeTruthy();

    // 2) 自动生成的命令携带静态 scriptUrl/Sha256 + 组合 WG 安装脚本经 /api/v1/bootstrap 输出一行 curl
    expect(await screen.findByText(/bootstrap\/bt_peer_/)).toBeTruthy();
    const onboardReq = requests.find((r) => r.url.endsWith('/apps/host-ops/onboard'));
    expect(JSON.parse(String(onboardReq?.init?.body)).params).toMatchObject({
      scriptUrl: expect.stringMatching(/\/agent\/khc-host-1\.4\.0$/),
      scriptSha256: 'a'.repeat(64),
    });
    const bootReq = requests.find((r) => r.url === '/api/v1/bootstrap');
    const bootPayload = JSON.parse(String(bootReq?.init?.body)) as { script: string };
    expect(bootPayload.script).toContain('# wg-peer-install');
    expect(bootPayload.script).toContain('echo host-ops-onboarded');

    // 展开完整脚本确认可下载/查看
    await userEvent.click(screen.getByRole('button', { name: '查看完整脚本内容' }));
    expect(await screen.findByText(/echo host-ops-onboarded/)).toBeTruthy();

    // 3) 一键检查通过后直接更新指纹并退出重新接入模式，恢复状态栏
    peerSnapshotHostKeyChanged = false;
    await userEvent.click(screen.getByRole('button', { name: '已执行，立即检查' }));
    await waitFor(() => expect(screen.getAllByText(/7%/).length).toBeGreaterThan(0));
  });

  it('节点 WireGuard 未 apply 时自动接入直接提示先「立即生效」，不误报请求参数不合法', async () => {
    peerBootstrapEnabled = true;
    peerWgScriptError = {
      code: 'not_applied',
      message: 'WireGuard 尚未 apply，无法生成安装脚本',
    };
    await openPeerOps();

    expect(
      await screen.findByText(
        '当前 Peer 的 WireGuard 配置尚未下发到节点，请先关闭抽屉并点击「立即生效」后重试。',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('请求参数不合法。')).toBeNull();
  });
});

/* ---------------------------------------------------------------------------
 * 防火墙段的并发加载（2026-11-16 U6）
 *
 * version 与 fw.show 互不依赖，必须并行发出。串行时总耗时是两者之和，
 * 而 Peer 目标走 SSH 那一跳要几百毫秒，串起来的代价很明显。
 * ------------------------------------------------------------------------- */

describe('防火墙加载的并发', () => {
  function verbOf(init: RequestInit | undefined): string {
    try {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return String(body?.params?.verb ?? '');
    } catch {
      return '';
    }
  }

  it('version 未返回前就已经发出 fw.show（串行实现会失败）', async () => {
    mockApi();

    // 关键：让 version 挂起一段真实时间。串行实现必须等它 resolve 才会发 fw.show，
    // 并行实现则会在它还没返回时就发出 fw.show。
    // 不注入延迟的话，mock 同步返回，串行与并行在请求序上无法区分（踩过这个坑）。
    const realFetch = globalThis.fetch;
    let versionResolved = false;
    let showSentBeforeVersionResolved: boolean | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const verb = verbOf(init);
        if (verb === 'version') {
          await new Promise((resolve) => setTimeout(resolve, 60));
          versionResolved = true;
          return (realFetch as typeof fetch)(input, init);
        }
        if (verb === 'fw.show') {
          showSentBeforeVersionResolved = !versionResolved;
          return (realFetch as typeof fetch)(input, init);
        }
        return (realFetch as typeof fetch)(input, init);
      }),
    );

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');

    expect(versionResolved).toBe(true);
    expect(showSentBeforeVersionResolved).toBe(true);
  });
});

describe('防火墙 nftables 一键安装与白名单模式（批次 2/3）', () => {
  it('缺 nftables 包时只渲染单个提示横幅，并支持 L2 一键安装后自动刷新', async () => {
    versionNft = false;
    versionNftInstallable = true;
    versionNftReason = 'missing_pkg';
    fwShowUnsupported = true;

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));

    expect(await screen.findByText('该主机尚未安装 nftables，防火墙功能暂不可用')).toBeTruthy();
    // 去重：不再同时渲染冗余的 E_UNSUPPORTED 红色错误横幅与「查看详情」按钮
    expect(screen.queryByText('该主机不支持 nftables，防火墙功能不可用。')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '一键安装 nftables' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('安装 nftables？')).toBeTruthy();
    await userEvent.click(within(confirmDialog).getByRole('button', { name: '立即安装' }));

    expect(await screen.findByText('web')).toBeTruthy();
    expect(requests.some((item) => item.url.endsWith('/apps/host-ops/install_nftables'))).toBe(true);
    expect(requests.some((item) => item.url.includes('/tasks/task-nft'))).toBe(true);
  });

  it('内核不支持 nf_tables 时仅提示不可用，不显示安装按钮', async () => {
    versionNft = false;
    versionNftInstallable = false;
    versionNftReason = 'no_kernel';
    fwShowUnsupported = true;

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));

    expect(await screen.findByText('当前主机内核不支持 nftables')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '一键安装 nftables' })).toBeNull();
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull();
  });

  it('切换「仅开面板应用」并关闭公网 SSH 22 时，要求 L2 强确认（仅勾选 VNC 确认）并下发模式参数', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    expect(await screen.findByText('web')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '仅开面板应用' }));
    expect(await screen.findByText('TCP/443 · caddy-site')).toBeTruthy();
    expect(screen.getByText('TCP/9000 · port-forward')).toBeTruthy();

    await userEvent.click(screen.getByLabelText(/关闭公网 SSH 22 端口/));
    await userEvent.click(screen.getByRole('button', { name: '立即生效' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('关闭节点 tyo-1 的公网 SSH 22 端口？')).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    const confirmBtn = within(dialog).getByRole('button', { name: '确认生效并关闭公网 SSH' });
    // 未勾选 VNC 可用确认时禁用
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);

    // L2 确认里同样带变更摘要（#06）
    expect(within(dialog).getByText('访问模式：宽松放行（默认） → 仅开面板应用')).toBeTruthy();
    await userEvent.click(within(dialog).getByLabelText(/我已确认云厂商 VNC 控制台可用/));
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(confirmBtn);

    expect(await screen.findByText(/请在 \d+ 秒内确认连接/)).toBeTruthy();
    const applyReq = requests.find((item) => item.url.endsWith('/apps/host-ops/call_task'));
    expect(applyReq).toBeTruthy();
    const sent = JSON.parse(String(applyReq?.init?.body)) as {
      params: { verb: string; params: { mode: string; closePublicSsh: boolean } };
    };
    expect(sent.params.verb).toBe('fw.apply');
    expect(sent.params.params.mode).toBe('allowlist');
    expect(sent.params.params.closePublicSsh).toBe(true);
  });
});

describe('主机「优化」标准表与低内存 Swap（P2）', () => {
  it('总内存 ≤ 2 GiB 且无 Swap 时状态带提示「未开 Swap」，点击直达优化表并支持一键开启 2G', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    const hint = await screen.findByText('未开 Swap');
    expect(hint).toBeTruthy();

    await userEvent.click(hint);
    expect((await screen.findAllByText('Swap 交换空间')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('TCP BBR 加速').length).toBeGreaterThan(0);
    expect(screen.getAllByText('系统日志（journald）').length).toBeGreaterThan(0);
    expect(screen.getAllByText('APT 缓存清理').length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '开启 2G' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('开启 2G Swap？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '开启 2G' }));

    await waitFor(() => {
      expect(screen.getAllByText('已开启 · 2.0 GiB').length).toBeGreaterThan(0);
    });
    expect(
      requests.some(
        (item) =>
          item.url.endsWith('/apps/host-ops/call_task') &&
          String(item.init?.body ?? '').includes('"verb":"tune.swap"'),
      ),
    ).toBe(true);
  });

  it('点击 Swap 行可进抽屉选 4G 档位并触发 call_task', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '系统优化' }));
    await screen.findAllByText('Swap 交换空间');

    await userEvent.click(screen.getAllByText('Swap 交换空间')[0]!);
    expect(await screen.findByRole('button', { name: '4G' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '4G' }));
    await userEvent.click(screen.getByRole('button', { name: '开启 4G Swap' }));
    // 审计 02（P0）：抽屉内先 L2 确认（换内容不换壳，不叠 Dialog），确认前不提交任务
    const confirm = await screen.findByRole('group', { name: '开启 4G Swap？' });
    expect(lastCallTaskVerb).toBe('');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.click(within(confirm).getByRole('button', { name: '开启 4G Swap' }));

    await waitFor(() => {
      expect(screen.getAllByText('已开启 · 4.0 GiB').length).toBeGreaterThan(0);
    });
  });

  it('Swap 抽屉「关闭」先在抽屉内确认，文案写明 OOM 风险、内存余量校验与恢复办法；取消不执行', async () => {
    tuneSwapState = {
      ...tuneSwapState,
      active: true,
      managed: true,
      external: false,
      totalBytes: 2 * 1024 * 1024 * 1024,
      sources: ['/swapfile'],
    };
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '系统优化' }));
    await screen.findAllByText('Swap 交换空间');
    await userEvent.click(screen.getAllByText('Swap 交换空间')[0]!);
    const drawer = await screen.findByRole('dialog');
    const dangerClose = () =>
      within(drawer)
        .getAllByRole('button', { name: '关闭' })
        .find((button) => button.className.includes('danger'));
    await waitFor(() => expect(dangerClose()).toBeTruthy());
    await userEvent.click(dangerClose()!);

    let confirm = await screen.findByRole('group', { name: '关闭并删除 Swap？' });
    expect(within(confirm).getByText(/OOM/)).toBeTruthy();
    expect(within(confirm).getByText(/校验可用内存余量/)).toBeTruthy();
    expect(within(confirm).getByText(/随时重新开启/)).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(lastCallTaskVerb).toBe('');

    await userEvent.click(dangerClose()!);
    confirm = await screen.findByRole('group', { name: '关闭并删除 Swap？' });
    await userEvent.click(within(confirm).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(lastCallTaskVerb).toBe('tune.swap'));
    await waitFor(() => expect(screen.getAllByText('未开启').length).toBeGreaterThan(0));
  });

  it('外部自带 Swap 隐藏操作按钮；内核不支持 BBR 时展示「内核不支持」并禁用开启', async () => {
    tuneSwapState = {
      ...tuneSwapState,
      active: true,
      managed: false,
      external: true,
      totalBytes: 512 * 1024 * 1024,
      sources: ['/dev/zram0'],
    };
    tuneBbrState = {
      supported: false,
      enabled: false,
      congestionControl: 'cubic',
      qdisc: 'pfifo_fast',
    };

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '系统优化' }));

    const table = screen.getByRole('table');
    expect((await screen.findAllByText('已开启 · 512 MiB（系统自带）')).length).toBeGreaterThan(0);
    expect(within(table).queryByRole('button', { name: '开启 2G' })).toBeNull();
    expect(within(table).queryByRole('button', { name: '关闭' })).toBeNull();
    expect(screen.getAllByText('内核不支持').length).toBeGreaterThan(0);
    const bbrBtn = screen.getByRole('button', { name: '开启' }) as HTMLButtonElement;
    expect(bbrBtn.disabled).toBe(true);
  });

  it('tune.status 失败时展示错误横幅与重试按钮', async () => {
    tuneErrorMode = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '系统优化' }));

    // 统一走 HostOpsErrorBanner：中文标题，Agent 原文收进详情（#07）
    expect(await screen.findByText('读取优化状态失败')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '查看详情' }));
    expect(await screen.findByText(/读取系统调优状态失败/)).toBeTruthy();
  });

  it('journald 已设 100M 上限时按钮切为「清理归档」，支持 2 天归档轮转清理与释放反馈', async () => {
    tuneJournalState = {
      available: true,
      usedBytes: 90 * 1024 * 1024,
      maxUse: '100M',
      managed: true,
    };
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '系统优化' }));

    expect((await screen.findAllByText('上限 100M')).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: '清理归档' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('清理 2 天前的历史日志归档？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '清理归档' }));

    await waitFor(() => {
      expect(screen.getAllByText('已清理系统日志（释放 62.0 MiB）').length).toBeGreaterThan(0);
    });
    const journalCall = requests.find(
      (item) =>
        item.url.endsWith('/apps/host-ops/call_task') &&
        String(item.init?.body ?? '').includes('"verb":"tune.journal-vacuum"'),
    );
    expect(journalCall).toBeTruthy();
    const sent = JSON.parse(String(journalCall?.init?.body)) as {
      params: { params: { maxSizeMb: number; vacuumDays: number } };
    };
    expect(sent.params.params).toEqual({ maxSizeMb: 100, vacuumDays: 2 });
  });
});

describe('保守白名单服务精简与进程中文说明（P1）', () => {
  it('精简镜像无白名单单元时隐藏「可精简系统服务」切换按钮', async () => {
    slimServicesMock = [];
    await renderRoute('/hubs/tyo-1/ops');
    await screen.findByRole('navigation', { name: '主机运维' });
    expect(screen.queryByRole('button', { name: '可精简系统服务' })).toBeNull();
  });

  it('可精简服务展示内存、不标「建议关闭」、snapd 被锁禁用、支持 L2 停用与一键启用恢复', async () => {
    slimServicesMock = [
      {
        id: 'ModemManager',
        unit: 'ModemManager.service',
        units: ['ModemManager.service'],
        active: 'active',
        sub: 'running',
        enabled: 'enabled',
        running: true,
        memoryBytes: 18 * 1024 * 1024,
        description: 'Modem Manager',
        blocked: false,
        blockedReason: null,
        canLogs: true,
      },
      {
        id: 'snapd',
        unit: 'snapd.service',
        units: ['snapd.service', 'snapd.socket', 'snapd.seeded.service'],
        active: 'active',
        sub: 'running',
        enabled: 'enabled',
        running: true,
        memoryBytes: 96 * 1024 * 1024,
        description: 'Snap Daemon',
        blocked: true,
        blockedReason: '当前已安装 snap 应用（oracle-cloud-agent），停用会连带停止这些应用',
        canLogs: true,
      },
    ];

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '可精简系统服务' }));

    expect(await screen.findByRole('table')).toBeTruthy();
    expect(screen.getAllByText('ModemManager.service').length).toBeGreaterThan(0);
    expect(screen.getAllByText('拨号与蜂窝猫管理').length).toBeGreaterThan(0);
    expect(screen.getAllByText('18.0 MiB').length).toBeGreaterThan(0);
    expect(screen.queryByText('建议关闭')).toBeNull();

    const disableButtons = screen.getAllByRole('button', { name: '停用' }) as HTMLButtonElement[];
    // 第一行 ModemManager 可点，第二行 snapd 因已装 snap 被禁用
    expect(disableButtons[0]!.disabled).toBe(false);
    expect(disableButtons[1]!.disabled).toBe(true);

    await userEvent.click(disableButtons[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('停用服务 ModemManager.service？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '停用' }));

    await waitFor(() => {
      expect(screen.getAllByText('已停用').length).toBeGreaterThan(0);
    });

    await userEvent.click(screen.getByRole('button', { name: '启用' }));
    await waitFor(() => {
      expect(screen.queryAllByText('已停用')).toHaveLength(0);
    });
  });

  it('进程列表展示中文短标，详情抽屉展示用途与建议并可跳往「可精简系统服务」', async () => {
    slimServicesMock = [
      {
        id: 'ModemManager',
        unit: 'ModemManager.service',
        units: ['ModemManager.service'],
        active: 'active',
        sub: 'running',
        enabled: 'enabled',
        running: true,
        memoryBytes: 18 * 1024 * 1024,
        description: 'Modem Manager',
        blocked: false,
        blockedReason: null,
        canLogs: true,
      },
    ];
    extraProcessesMock = [
      {
        pid: 888,
        ppid: 1,
        name: 'ModemManager',
        user: 'root',
        cpu: 0.2,
        mem: 18,
        startTime: NOW - 600,
        cmdline: '/usr/sbin/ModemManager',
      },
    ];

    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '进程' }));
    await userEvent.click(await screen.findByRole('button', { name: '显示全部' }));

    expect((await screen.findAllByText('拨号与蜂窝猫管理')).length).toBeGreaterThan(0);
    await userEvent.click(screen.getAllByText('ModemManager')[0]!);

    expect(await screen.findByText('用途')).toBeTruthy();
    expect(screen.getByText('建议')).toBeTruthy();
    const goBtn = await screen.findByRole('button', { name: '前往停用该服务' });
    await userEvent.click(goBtn);

    expect(await screen.findByRole('button', { name: '停用' })).toBeTruthy();
  });
});

/* ---------------------------------------------------------------------------
 * 审计 apps-ops P1（#03 #04 #05 #06 #08）：防火墙草稿、确认倒计时、应用确认与离线四态。
 * ------------------------------------------------------------------------- */

describe('防火墙编辑与确认（审计 apps-ops #03–#06）', () => {
  it('#03 抽屉文案统一为草稿语义；非法端口在抽屉内逐字段红字，抽屉不关闭', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).queryByText(/保存后会立即应用/)).toBeNull();
    expect(within(drawer).getByText(/这里只修改草稿/)).toBeTruthy();

    await userEvent.click(within(drawer).getByRole('button', { name: '添加规则' }));
    const portInputs = within(drawer).getAllByLabelText('端口');
    await userEvent.type(portInputs[portInputs.length - 1] as HTMLElement, '70000');
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    // 错误在抽屉内：汇总 + 字段级红字（指明是「端口」）
    expect(await within(drawer).findByText('有 1 处输入不正确，请按红字修改后再保存')).toBeTruthy();
    expect(within(drawer).getByText('端口：端口格式不正确（示例：22 或 8000-8100）')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBe(drawer);

    // 改正后字段红字消失，保存成功关闭抽屉
    const fixed = within(drawer).getAllByLabelText('端口');
    const last = fixed[fixed.length - 1] as HTMLInputElement;
    await userEvent.clear(last);
    expect(within(drawer).queryByText(/端口：端口格式不正确/)).toBeNull();
    await userEvent.type(last, '8443');
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));
    expect(await screen.findByText('有未生效的规则修改')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('#04 草稿在切换分段后保留；apply 可重试失败点「重试」重新提交 apply 而不是覆盖草稿', async () => {
    taskState = 'error';
    taskErrorCode = 'E_BUSY';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await saveDraftWithPort('8080');
    expect(await screen.findByText('有未生效的规则修改')).toBeTruthy();

    // 切到服务分段再切回：回读只刷新只读部分，草稿仍在
    await userEvent.click(screen.getByRole('button', { name: '服务' }));
    await userEvent.click(screen.getByRole('button', { name: '防火墙' }));
    await waitFor(() =>
      expect(
        requests.filter((item) => String(item.init?.body ?? '').includes('"verb":"fw.show"')).length,
      ).toBeGreaterThan(1),
    );
    expect(await screen.findByText('有未生效的规则修改')).toBeTruthy();
    expect(screen.getAllByText('8080').length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '立即生效' }));
    await confirmFirewallApply();
    expect(await screen.findByText('节点正在执行另一个写操作，请稍后重试。')).toBeTruthy();
    const applyCalls = () =>
      requests.filter((item) => item.url.endsWith('/apps/host-ops/call_task')).length;
    const before = applyCalls();
    taskState = 'done';
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(/请在 \d+ 秒内确认连接/)).toBeTruthy();
    expect(applyCalls()).toBe(before + 1);
  });

  it('#04 apply 冲突（E_CONFLICT）不给重试，提示先放弃修改', async () => {
    taskState = 'error';
    taskErrorCode = 'E_CONFLICT';
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await saveDraftWithPort('8090');
    await userEvent.click(await screen.findByRole('button', { name: '立即生效' }));
    await confirmFirewallApply();
    expect(
      await screen.findByText('防火墙已被其他操作修改：请先「放弃修改」载入最新规则，再重新编辑'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('#05 倒计时以服务端 pending.secondsLeft 为准；过期确认给出「确认已超时，规则已回滚」并保留草稿', async () => {
    fwPendingSecondsLeft = 12;
    fwConfirmConflict = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await saveDraftWithPort('8085');
    await userEvent.click(await screen.findByRole('button', { name: '立即生效' }));
    await confirmFirewallApply();

    const waiting = await screen.findByText(/请在 \d+ 秒内确认连接/);
    const seconds = Number(/请在 (\d+) 秒/.exec(waiting.textContent ?? '')?.[1]);
    expect(seconds).toBeLessThanOrEqual(12);
    expect(seconds).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '确认连接' }));
    expect(await screen.findByText('确认已超时，规则已回滚')).toBeTruthy();
    // 没有落到通用的「操作与当前状态冲突」
    expect(screen.queryByText('操作与当前状态冲突，请刷新后重试。')).toBeNull();
    // 修改保留为草稿，可检查后重新应用
    expect(screen.getByText('有未生效的规则修改')).toBeTruthy();
  });

  it('#05 倒计时归零后先回读主机状态，核实无 pending 才显示「已自动回滚」', async () => {
    fwPendingSecondsLeft = 2;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    try {
      await renderRoute('/hubs/tyo-1/ops');
      await user.click(await screen.findByRole('button', { name: '防火墙' }));
      await screen.findByText('web');
      await saveDraftWithPort('8086', user);
      await user.click(await screen.findByRole('button', { name: '立即生效' }));
      await confirmFirewallApply(user);
      expect(await screen.findByText(/请在 [12] 秒内确认连接/)).toBeTruthy();

      const showCalls = () =>
        requests.filter((item) => String(item.init?.body ?? '').includes('"verb":"fw.show"')).length;
      const before = showCalls();
      fwPendingActive = false; // 服务端已回滚
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await screen.findByText('未在 60 秒内确认，已自动回滚')).toBeTruthy();
      expect(showCalls()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#06 应用前 L2 确认展示变更摘要；切到「仅开面板应用」时列出将被拦截的监听端口', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    await screen.findByText('web');
    await userEvent.click(screen.getByRole('button', { name: '仅开面板应用' }));
    await userEvent.click(screen.getByRole('button', { name: '立即生效' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('将防火墙变更下发到 tyo-1？')).toBeTruthy();
    expect(within(dialog).getByText('访问模式：宽松放行（默认） → 仅开面板应用')).toBeTruthy();
    expect(within(dialog).getByText('规则：无变化')).toBeTruthy();
    expect(within(dialog).getByText('以下 TCP 监听端口未在面板登记，切换后将被拦截')).toBeTruthy();
    // sing-box 8388 未登记 → 列出；SSH 22、面板应用 443、回环 2019、Agent 入口 8880 不列
    expect(within(dialog).getByText('TCP/8388 · sing-box')).toBeTruthy();
    expect(within(dialog).queryByText(/TCP\/22\b/)).toBeNull();
    expect(within(dialog).queryByText(/TCP\/443\b/)).toBeNull();
    expect(within(dialog).queryByText(/TCP\/2019\b/)).toBeNull();
    expect(within(dialog).queryByText(/TCP\/8880\b/)).toBeNull();

    // 取消则不下发
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(requests.some((item) => item.url.endsWith('/apps/host-ops/call_task'))).toBe(false);
  });
});

describe('离线四态（审计 apps-ops #08 / render #3）', () => {
  it('离线且无缓存：服务表显示「节点离线，无法读取…」+ 重试连接，而不是永久骨架', async () => {
    overviewOffline = true;
    await renderRoute('/hubs/tyo-1/ops');
    expect(await screen.findByText('节点离线，无法读取服务')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '重试连接' }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/以下为缓存状态/)).toBeNull();
    // 不调用 host-ops 读接口
    expect(requests.some((item) => item.url.endsWith('/apps/host-ops/call'))).toBe(false);
  });

  it('离线且无缓存：防火墙分段不展示默认「宽松放行 / 没有规则」假状态', async () => {
    overviewOffline = true;
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '防火墙' }));
    expect(await screen.findByText('节点离线，无法读取防火墙')).toBeTruthy();
    expect(screen.queryByText('还没有本系统管理的规则')).toBeNull();
    expect(screen.queryByRole('button', { name: '仅开面板应用' })).toBeNull();
  });

  it('深链 ?unit=&user= 自动切到服务段并打开单元日志抽屉', async () => {
    await renderRoute('/hubs/tyo-1/ops?unit=khc-magpie-default.service&user=khc-app-magpie');
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('heading', { name: /khc-magpie-default\.service/ }),
    ).toBeTruthy();
    expect(await within(dialog).findByText(/caddy\[881\]: serving/)).toBeTruthy();
    const svcCalls = requests
      .filter((req) => req.url.endsWith('/apps/host-ops/call') && req.init?.body)
      .map(
        (req) =>
          JSON.parse(String(req.init!.body)) as {
            params: { verb: string; params: Record<string, unknown> };
          },
      );
    expect(
      svcCalls.some(
        (c) =>
          c.params.verb === 'svc.logs' &&
          c.params.params.unit === 'khc-magpie-default.service' &&
          c.params.params.user === 'khc-app-magpie',
      ),
    ).toBe(true);
  });

  it('深链 ?seg=keys 自动切换到 SSH 访问分段', async () => {
    await renderRoute('/hubs/tyo-1/ops?seg=keys');
    await waitFor(() => {
      const calls = requests
        .filter((req) => req.url.endsWith('/apps/host-ops/call') && req.init?.body)
        .map((req) => JSON.parse(String(req.init!.body)) as { params: { verb: string } });
      expect(calls.some((c) => c.params.verb === 'keys.list')).toBe(true);
    });
  });

  it('深链 ?seg=ports：录入开放端口区间自动拆分独立端口、从当前监听导入并持久化到节点 openPorts', async () => {
    await renderRoute('/hubs/tyo-1/ops?seg=ports');
    expect(await screen.findByText('已开放端口池')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '录入开放端口' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.type(within(drawer).getByLabelText('端口'), '20000-20005');
    await userEvent.click(within(drawer).getByRole('button', { name: '加入端口池' }));
    await userEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(nodeOpenPortsState).toEqual([
        { port: '20000', proto: 'both', note: '' },
        { port: '20001', proto: 'both', note: '' },
        { port: '20002', proto: 'both', note: '' },
        { port: '20003', proto: 'both', note: '' },
        { port: '20004', proto: 'both', note: '' },
        { port: '20005', proto: 'both', note: '' },
      ]);
    });

    await userEvent.click(screen.getByRole('button', { name: '从当前监听导入' }));
    await waitFor(() => {
      // 回环 127.0.0.1:2019 被过滤，公网 22/443/8388/8880 导入
      expect(nodeOpenPortsState.some((item) => item.port === '443')).toBe(true);
      expect(nodeOpenPortsState.some((item) => item.port === '2019')).toBe(false);
    });
  });

  it('防火墙动态显示非 22 SSH 端口（250）、双维度 SSH 状态与「系统保留」保护语义', async () => {
    fwSshPortsState = [250];
    sshPasswordAuth = false;
    await renderRoute('/hubs/tyo-1/ops?seg=firewall');
    expect(await screen.findByText('TCP/250')).toBeTruthy();
    expect(screen.getByText('公网已放行')).toBeTruthy();
    expect(screen.getByText('密码登录已关闭（仅密钥可登录）')).toBeTruthy();
    expect(screen.getAllByText('系统保留').length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: '仅开面板应用' }));
    expect(await screen.findByLabelText(/关闭公网 SSH 250 端口/)).toBeTruthy();
    await userEvent.click(screen.getByLabelText(/关闭公网 SSH 250 端口/));
    await userEvent.click(screen.getByRole('button', { name: '立即生效' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('关闭节点 tyo-1 的公网 SSH 250 端口？')).toBeTruthy();
    expect(within(dialog).getByText('公网 SSH 250：关闭（仅 WireGuard 内网可登录）')).toBeTruthy();
  });

  it('防火墙展示非 22 受保护 SSH 端口，支持「一键关闭非应用端口」L2 确认并在取消时还原', async () => {
    fwSshPortsState = [22222];
    await renderRoute('/hubs/tyo-1/ops?seg=firewall');
    expect(await screen.findByText('TCP/22222')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '一键关闭非应用端口' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/当前自动保留 SSH 端口：22222/)).toBeTruthy();
    expect(within(dialog).getByText('TCP/8388 · sing-box')).toBeTruthy();

    // 取消后恢复回宽松放行（不残留未确认草稿）
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('button', { name: '一键关闭非应用端口' })).toBeTruthy();

    // 再次点击并确认下发
    await userEvent.click(screen.getByRole('button', { name: '一键关闭非应用端口' }));
    await confirmFirewallApply();
    const applyTask = requests.find(
      (req) =>
        req.url.endsWith('/apps/host-ops/call_task') &&
        String(req.init?.body ?? '').includes('"verb":"fw.apply"'),
    );
    expect(applyTask).toBeTruthy();
    expect(String(applyTask?.init?.body)).toContain('"mode":"allowlist"');
  });

  it('防火墙首次加载期间不闪现默认宽松策略/端口 22，加载后支持展开查看当前生效 nft 规则', async () => {
    fwModeState = 'allowlist';
    fwSshPortsState = [250];
    fwLiveRuleset = 'table inet khc_fw {\n\tchain input {\n\t\ttcp dport 250 accept\n\t}\n}\n';
    fwShowPendingGate = true;
    await renderRoute('/hubs/tyo-1/ops?seg=firewall');
    await waitFor(() => {
      expect(fwShowResolve).not.toBeNull();
    });
    // 加载完成前不应闪现默认的「一键关闭非应用端口」或「端口 22」
    expect(screen.queryByRole('button', { name: '一键关闭非应用端口' })).toBeNull();
    expect(screen.queryByText('端口 22')).toBeNull();

    // 放行 fw.show 响应
    fwShowPendingGate = false;
    const resolveShow = fwShowResolve!;
    fwShowResolve = null;
    resolveShow(
      json({
        ok: true,
        data: {
          baseRev: 'fw-rev-1',
          pending: null,
          mode: 'allowlist',
          closePublicSsh: false,
          liveRuleset: fwLiveRuleset,
          sshd: {
            port: 250,
            ports: [250],
            pubkeyAuthentication: true,
            passwordAuthentication: true,
            permitRootLogin: 'yes',
            managed: false,
          },
          appPorts: [{ app: 'caddy-site', proto: 'tcp', port: 8443 }],
          wgInterfaces: ['khc0'],
          wgSubnets: ['10.99.0.0/24'],
          protected: { sshPorts: [250], wgPorts: [51820], fixedPorts: [2053] },
          rules: [
            { id: '__ssh_250', action: 'allow', proto: 'tcp', port: '250', source: '0.0.0.0/0', note: 'SSH', locked: true },
          ],
        },
      }),
    );

    expect(await screen.findByText('TCP/250')).toBeTruthy();
    const toggle = screen.getByRole('button', { name: '查看当前生效 nft 规则' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText(/tcp dport 250 accept/)).toBeTruthy();
  });

  it('SSH 访问在 PubkeyAuthentication=no 时提供「开启公钥认证」按钮并保持密码登录状态不变', async () => {
    sshAccessPolicyMode = true;
    sshPasswordAuth = true;
    sshPubkeyAuth = false;
    await renderRoute('/hubs/tyo-1/ops?seg=keys');

    expect(await screen.findByText('未开启')).toBeTruthy();
    expect(screen.getByText(/PubkeyAuthentication no/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '开启公钥认证' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('开启 SSH 公钥认证？')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: '开启公钥认证' }));

    await waitFor(() => {
      const setAuthReq = requests.find(
        (req) =>
          req.url.endsWith('/apps/host-ops/call') &&
          String(req.init?.body ?? '').includes('"verb":"ssh.set-auth"'),
      );
      expect(setAuthReq).toBeTruthy();
      const parsed = JSON.parse(String(setAuthReq!.init!.body)) as {
        params: { params: { passwordAuthentication: boolean; user: string } };
      };
      expect(parsed.params.params.passwordAuthentication).toBe(true);
      expect(parsed.params.params.user).toBe('root');
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '开启公钥认证' })).toBeNull();
    });
  });

  it('Hub 端口分段展示「网络监听」列表并默认过滤系统/临时端口，切换显示全部后可见', async () => {
    await renderRoute('/hubs/tyo-1/ops?seg=ports');
    expect(await screen.findByText('网络监听')).toBeTruthy();
    expect(await screen.findByText('hermes')).toBeTruthy();
    expect(screen.getByText('9120')).toBeTruthy();
    // 系统噪音与 UDP 临时口默认隐藏
    expect(screen.queryByText('systemd-resolve')).toBeNull();
    expect(screen.queryByText('54355')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /显示全部（含 2 条系统\/临时）/ }));
    expect(await screen.findByText('systemd-resolve')).toBeTruthy();
    expect(screen.getByText('54355')).toBeTruthy();
  });

  it('Peer 运维抽屉「监听」分段展示业务监听并支持复制地址；卸载后报错时可一键「解除接入」回到未接入态', async () => {
    hostOpsConfig = {
      peers: {
        'peer-1': {
          enabled: true,
          host: '10.99.0.2',
          port: 22,
          user: 'khcops',
          hostKey: 'ssh-ed25519 PEERHOSTKEY',
        },
      },
    };
    await renderRoute('/hubs/tyo-1/wireguard?drawer=peer:peer-1');
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('tab', { name: '运维' }));
    await userEvent.click(await within(drawer).findByRole('button', { name: '监听' }));

    expect(await within(drawer).findByText('hermes')).toBeTruthy();
    expect(within(drawer).getByText('9120')).toBeTruthy();
    expect(within(drawer).queryByText('systemd-resolve')).toBeNull();
    expect(within(drawer).getAllByRole('button', { name: '复制地址' }).length).toBeGreaterThan(0);

    // 模拟在 Peer 上已卸载主机运维导致 SSH 拒绝：仅展示一条顶层错条，并提供「已卸载，解除接入」
    peerSnapshotSshDenied = true;
    await userEvent.click(within(drawer).getByRole('button', { name: '刷新' }));
    expect(await within(drawer).findByText('公钥被拒绝，请重新执行接入命令。')).toBeTruthy();
    // 确认没有重复两条相同错误条
    expect(within(drawer).getAllByText('公钥被拒绝，请重新执行接入命令。').length).toBe(1);

    await userEvent.click(within(drawer).getByRole('button', { name: '已卸载，解除接入' }));
    expect(await within(drawer).findByText(/解除「peer-1」的主机运维接入/)).toBeTruthy();
    await userEvent.click(within(drawer).getByRole('button', { name: '确认解除接入' }));

    // 解除接入后立即回到「接入主机运维」初始态，且 hostOpsConfig.peers 不再包含 peer-1
    expect(await within(drawer).findByText('接入主机运维')).toBeTruthy();
    expect((hostOpsConfig.peers as Record<string, unknown>)['peer-1']).toBeUndefined();
  });
});

describe('主机服务目录（ADR-0027）', () => {
  function catalogItem(unit: string, overrides: Record<string, unknown> = {}) {
    return {
      unit,
      group: 'ours',
      description: unit,
      active: 'active',
      sub: 'running',
      enabled: 'enabled',
      memoryBytes: 12 * 1024 * 1024,
      ports: [],
      pids: [],
      canStart: false,
      canStop: true,
      canRestart: true,
      canLogs: true,
      ...overrides,
    };
  }

  const AGENT_REASON = 'Agent 是面板的连接通道，不能停止';

  function defaultCatalog() {
    return [
      catalogItem('khc-agent.service', { canStop: false, stopBlockedReason: AGENT_REASON }),
      catalogItem('caddy.service', {
        ports: [
          { proto: 'tcp', port: 443, scope: 'all' },
          { proto: 'tcp', port: 2019, scope: 'loopback' },
        ],
        pids: [3522],
      }),
      catalogItem('wg-quick@wg0.service', { sub: 'exited' }),
      catalogItem('khc-swap.service', { active: 'inactive', sub: 'dead', canStart: true, canStop: false }),
      catalogItem('nginx.service', { group: 'common', pids: [42], ports: [{ proto: 'tcp', port: 80, scope: 'all' }] }),
    ];
  }

  function calls(verb: string): Record<string, unknown>[] {
    return requests
      .filter((req) => req.url.endsWith('/apps/host-ops/call') && req.init?.body)
      .map((req) => JSON.parse(String(req.init!.body)) as { params: { verb: string; params: Record<string, unknown> } })
      .filter((body) => body.params.verb === verb)
      .map((body) => body.params.params);
  }

  async function row(unit: string): Promise<HTMLTableRowElement> {
    const found = (await screen.findAllByText(unit))
      .map((element) => element.closest('tr'))
      .find((element): element is HTMLTableRowElement => element !== null);
    if (!found) throw new Error(`missing row ${unit}`);
    return found;
  }

  async function openMenu(unit: string) {
    await userEvent.click(within(await row(unit)).getByRole('button', { name: '更多操作' }));
  }

  it('按分组列出目录，停掉的服务仍在并可直接启动', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');

    const stopped = await row('khc-swap.service');
    expect(within(stopped).getByText('已停止')).toBeTruthy();
    expect(within(await row('caddy.service')).getByText('443, 2019')).toBeTruthy();
    expect(screen.queryByText('nginx.service')).toBeNull();
    expect(calls('svc.list')).toHaveLength(0);

    await openMenu('khc-swap.service');
    expect(screen.queryByRole('menuitem', { name: '停止' })).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: '启动' }));
    await waitFor(() => expect(screen.getAllByText('已启动 khc-swap.service').length).toBeGreaterThan(0));
    expect(calls('svc.start')).toEqual([{ unit: 'khc-swap.service' }]);

    await userEvent.click(screen.getByRole('button', { name: '常见服务' }));
    expect(await row('nginx.service')).toBeTruthy();
    expect(screen.queryByText('caddy.service')).toBeNull();
  });

  it('详情里显示 Caddy 版本，确认后按候选版本升级', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await row('caddy.service'));
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(await within(drawer).findByRole('button', { name: '升级到 2.11.9' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('升级 caddy 到 2.11.9？'));
    expect(requests.some((req) => req.url.endsWith('/call_task'))).toBe(false);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '升级' }));
    await waitFor(() => expect(requests.some((req) => req.url.endsWith('/call_task'))).toBe(true));
    const task = requests.find((req) => req.url.endsWith('/call_task'));
    expect(JSON.parse(String(task!.init!.body)).params).toEqual({
      target: 'self',
      verb: 'pkg.upgrade',
      params: { unit: 'caddy.service', version: '2.11.9', controlPort: 8880 },
    });
  });

  it('云厂商组件：只列能操作的，没有卸载途径的只给停用；卸载需输入组件标识', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '云厂商组件' }));

    await openMenu('腾讯云自动化助手');
    expect(screen.getByRole('menuitem', { name: '停用' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /卸载/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    // 面板操作不了的不进表格，只在表下写明去哪里处理
    expect(within(screen.getByRole('table')).queryByText('阿里云云安全中心')).toBeNull();
    expect(screen.getByText('检测到阿里云云安全中心：请在阿里云云安全中心控制台卸载')).toBeTruthy();

    await openMenu('AWS Systems Manager 代理');
    await userEvent.click(screen.getByRole('menuitem', { name: '卸载' }));
    const confirm = await screen.findByRole('dialog');
    expect(confirm.textContent).toContain('snap remove amazon-ssm-agent');
    const submit = within(confirm).getByRole('button', { name: '卸载' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(within(confirm).getByRole('textbox'), 'aws-ssm');
    await userEvent.click(submit);
    await waitFor(() => expect(requests.some((req) => req.url.endsWith('/call_task'))).toBe(true));
    const task = requests.find((req) => req.url.endsWith('/call_task'));
    expect(JSON.parse(String(task!.init!.body)).params).toEqual({
      target: 'self',
      verb: 'vendor.uninstall',
      params: { id: 'aws-ssm', confirm: 'aws-ssm' },
    });
  });

  it('卸载掉最后一个云厂商组件后，空列表说明没有检测到组件', async () => {
    catalogMock = defaultCatalog();
    const real = globalThis.fetch;
    let removed = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/call_task')) removed = true;
      if (removed && String(init?.body ?? '').includes('"vendor.list"')) {
        return json({ ok: true, data: { components: [] } });
      }
      return real(input, init);
    });
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: '云厂商组件' }));
    await openMenu('AWS Systems Manager 代理');
    await userEvent.click(screen.getByRole('menuitem', { name: '卸载' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.type(within(confirm).getByRole('textbox'), 'aws-ssm');
    await userEvent.click(within(confirm).getByRole('button', { name: '卸载' }));
    expect(await screen.findByText(zh.hostOps.vendor.empty, undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText(zh.ops.noData)).toBeNull();
  });

  it('启动失败时直接显示节点给的原因', async () => {
    catalogMock = [
      catalogItem('mariadb.service', { active: 'inactive', sub: 'dead', canStart: true, canStop: false }),
    ];
    await renderRoute('/hubs/tyo-1/ops');
    await openMenu('mariadb.service');
    await userEvent.click(screen.getByRole('menuitem', { name: '启动' }));
    expect(await screen.findByText('启动失败: Job for mariadb.service failed')).toBeTruthy();
  });

  it('读服务目录失败时显示节点原因，不套用防火墙文案', async () => {
    catalogMock = defaultCatalog();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.body ?? '').includes('"svc.catalog"')) {
        return json({ ok: false, error: { code: 'E_UNSUPPORTED', message: 'systemctl 不可用: 连接中断' } });
      }
      return real(input, init);
    });
    await renderRoute('/hubs/tyo-1/ops');
    expect(await screen.findByText('systemctl 不可用: 连接中断')).toBeTruthy();
    expect(screen.queryByText(zh.hostOps.errors.E_UNSUPPORTED)).toBeNull();
  });

  it('控制通道单元的停止按 Agent 给的原因置灰；停止其他服务需确认并带上接入端口', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');

    await openMenu('khc-agent.service');
    const blocked = screen.getByRole('menuitem', { name: /停止/ });
    expect(blocked.getAttribute('aria-disabled') === 'true' || blocked.hasAttribute('disabled')).toBe(true);
    await userEvent.keyboard('{Escape}');

    await openMenu('wg-quick@wg0.service');
    await userEvent.click(screen.getByRole('menuitem', { name: '停止' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText(/Peer 会断开/)).toBeTruthy();
    expect(calls('svc.stop')).toHaveLength(0);
    await userEvent.click(within(confirm).getByRole('button', { name: '停止' }));
    await waitFor(() => expect(calls('svc.stop')).toEqual([{ unit: 'wg-quick@wg0.service', controlPort: 8880 }]));
  });

  it('控制通道单元延迟重启时提示 Agent 返回的说明', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');
    await openMenu('khc-agent.service');
    await userEvent.click(screen.getByRole('menuitem', { name: '重启' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: '重启' }));
    await waitFor(() => expect(screen.getAllByText('Agent 将在 2 秒后重启').length).toBeGreaterThan(0));
  });

  it('行点击在抽屉里看端口与日志；抽屉里停止会先关抽屉再页面级确认', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');

    await userEvent.click(await row('caddy.service'));
    const drawer = await screen.findByRole('dialog');
    expect(drawer.textContent).toContain(
      `443 ${zh.hostOps.listening.scopeAll}、2019 ${zh.hostOps.listening.scopeLoopback}`,
    );
    expect(within(drawer).getByText('已开启')).toBeTruthy();
    expect(await within(drawer).findByText(/serving/)).toBeTruthy();
    expect(calls('svc.logs')[0]).toMatchObject({ unit: 'caddy.service', lines: 50 });

    await userEvent.click(within(drawer).getByRole('button', { name: '停止' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('停止服务 caddy.service？'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止' }));
    await waitFor(() => expect(calls('svc.stop')).toHaveLength(1));
  });

  it('从进程详情跳到所属服务', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops');
    await userEvent.click(await screen.findByRole('button', { name: /^CPU/ }));
    await userEvent.click(await row('nginx'));
    await userEvent.click(await screen.findByRole('button', { name: '管理所属服务' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('nginx.service'));
    expect(await row('nginx.service')).toBeTruthy();
  });

  it('从监听端口行跳到所属服务', async () => {
    catalogMock = defaultCatalog();
    await renderRoute('/hubs/tyo-1/ops?seg=ports');
    const sshdRow = await row('sshd: /usr/sbin/sshd -D');
    await userEvent.click(await within(sshdRow).findByRole('button', { name: '更多操作' }));
    await userEvent.click(screen.getByRole('menuitem', { name: '管理所属服务' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('caddy.service'));
  });

  it('旧 Agent 不认识 svc.catalog 时回落到原服务列表并提示升级', async () => {
    await renderRoute('/hubs/tyo-1/ops');
    expect(await row('caddy.service')).toBeTruthy();
    expect(screen.getByText(/节点 Agent 版本较旧/)).toBeTruthy();
    expect(calls('svc.list')).toHaveLength(1);
  });
});
