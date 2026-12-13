/**
 * WireGuard Peer 删除 / WireGuard 卸载的闭环依赖扫描、联动清理与对端一键卸载脚本预取。
 *
 * 供「网络页（删 Peer / 卸载 WG）」与「节点设置 → 组件（卸载 WG）」共用，
 * 同时提供「应用页」孤立 Peer 站点检测，避免同一套口径在多处分叉。
 */
import type { QueryClient } from '@tanstack/react-query';
import { fetchAppConfig, hostFwMessages } from './apps';
import { createBootstrapCommand } from './agent';
import { ApiError } from './client';
import {
  PORT_FORWARD_APP,
  forwardEnvelopeError,
  normalizeForwardConfig,
  runForwardAction,
  saveForwardConfig,
  type ForwardConfig,
  type ForwardRule,
} from './forwards';
import {
  HOST_OPS_APP,
  HOST_OPS_TARGET_SELF,
  applyHostOpsConfig,
  callHostOps,
  normalizeFirewallShow,
  normalizeHostOpsConfig,
  normalizeOnboard,
  onboardHostOps,
  type HostOpsConfig,
  type HostOpsPeerConfig,
} from './hostOps';
import { markAppConfigApplied, writeBackAppConfig } from './queries';
import {
  CADDY_SITE_APP,
  envelopeErrorText,
  normalizeCaddyConfig,
  runCaddyAction,
  saveCaddyConfig,
  splitUpstreamHostPort,
  type CaddyConfig,
  type CaddySite,
} from './sites';
import {
  WIREGUARD_APP,
  clientConfigText,
  normalizeWgConfig,
  runWireGuardAction,
  type WgConfig,
  type WgPeer,
} from './wireguard';

/* ----------------------------------------------------------- IP / 网段工具 */

export function stripCidrHost(value: string): string {
  const trimmed = value.trim();
  const slash = trimmed.indexOf('/');
  const host = (slash >= 0 ? trimmed.slice(0, slash) : trimmed).trim();
  return host.replace(/^\[|\]$/g, '');
}

function parseIpv4(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

/**
 * 判断 IPv4 地址是否落在给定 CIDR（如 10.99.0.1/24）网段内。
 * 默认排除 CIDR 本身的主机地址（通常是 Hub 接口 IP），只命中 Peer 地址。
 */
export function isIpv4InCidr(
  ip: string,
  cidr: string,
  options?: { excludeCidrHost?: boolean },
): boolean {
  if (!cidr.trim()) return false;
  const [hubIpRaw, prefixRaw] = cidr.trim().split('/');
  if (!hubIpRaw || prefixRaw === undefined || !/^\d{1,2}$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > 32) return false;
  const hubIpInt = parseIpv4(hubIpRaw);
  const targetInt = parseIpv4(ip);
  if (hubIpInt === null || targetInt === null) return false;
  const excludeSelf = options?.excludeCidrHost ?? true;
  if (excludeSelf && ip.trim() === hubIpRaw.trim()) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return ((targetInt & mask) >>> 0) === ((hubIpInt & mask) >>> 0);
}

export function peerHostIps(peer: Pick<WgPeer, 'allowedIps'>): Set<string> {
  const ips = new Set<string>();
  for (const raw of peer.allowedIps) {
    const ip = stripCidrHost(raw);
    if (ip) ips.add(ip);
  }
  return ips;
}

function allWgPeerIps(wgConfig: Pick<WgConfig, 'peers'>): Set<string> {
  const ips = new Set<string>();
  for (const peer of wgConfig.peers) {
    for (const ip of peerHostIps(peer)) ips.add(ip);
  }
  return ips;
}

function siteUpstreamHosts(site: CaddySite): string[] {
  if (site.kind !== 'proxy') return [];
  const raw = site.upstreams.length > 0 ? site.upstreams : site.upstream ? [site.upstream] : [];
  const hosts: string[] = [];
  for (const item of raw) {
    const { host } = splitUpstreamHostPort(item);
    const normalized = stripCidrHost(host);
    if (normalized) hosts.push(normalized);
  }
  return hosts;
}

/* ----------------------------------------------------------- 纯函数影响匹配 */

/** 匹配目标指向该 Peer 任意 WG IP 的端口转发规则（包含启用与已停用）。 */
export function findPeerImpactedForwards(
  config: ForwardConfig,
  peer: Pick<WgPeer, 'allowedIps'>,
): ForwardRule[] {
  const ips = peerHostIps(peer);
  if (ips.size === 0) return [];
  return config.forwards.filter((rule) => ips.has(stripCidrHost(rule.targetHost)));
}

/** 匹配目标指向任意 Peer IP 或 WG 接口网段（不含 Hub 自身 IP）的端口转发规则。 */
export function findWgImpactedForwards(
  config: ForwardConfig,
  wgConfig: WgConfig,
): ForwardRule[] {
  const peerIps = allWgPeerIps(wgConfig);
  const subnet = wgConfig.interface.address;
  return config.forwards.filter((rule) => {
    const target = stripCidrHost(rule.targetHost);
    if (!target) return false;
    return peerIps.has(target) || isIpv4InCidr(target, subnet, { excludeCidrHost: true });
  });
}

/** 匹配来源 Peer 命中或任一上游指向该 Peer IP 的反代站点 / 已发布应用。 */
export function findPeerImpactedSites(
  config: CaddyConfig,
  peer: Pick<WgPeer, 'name' | 'allowedIps'>,
): CaddySite[] {
  const ips = peerHostIps(peer);
  return config.sites.filter((site) => {
    if (site.kind !== 'proxy') return false;
    if (site.sourcePeer && site.sourcePeer === peer.name) return true;
    return siteUpstreamHosts(site).some((host) => ips.has(host));
  });
}

/** 匹配依赖 WireGuard 的反代站点（含 sourcePeer 或指向任一 Peer / WG 网段）。 */
export function findWgImpactedSites(config: CaddyConfig, wgConfig: WgConfig): CaddySite[] {
  const peerIps = allWgPeerIps(wgConfig);
  const subnet = wgConfig.interface.address;
  return config.sites.filter((site) => {
    if (site.kind !== 'proxy') return false;
    if (site.sourcePeer) return true;
    return siteUpstreamHosts(site).some(
      (host) => peerIps.has(host) || isIpv4InCidr(host, subnet, { excludeCidrHost: true }),
    );
  });
}

/**
 * 识别「应用」页中指向已删除 Peer 或已卸载 WireGuard 的孤立反代站点。
 * 仅在 WireGuard 状态或配置已就绪时判断，避免加载中误报。
 */
export function findOrphanPeerSites(
  caddyConfig: CaddyConfig,
  wgConfig: WgConfig | null,
  wgInstalled: boolean | null,
): CaddySite[] {
  if (wgInstalled === false) {
    const subnet = wgConfig?.interface.address ?? '';
    return caddyConfig.sites.filter((site) => {
      if (site.kind !== 'proxy') return false;
      if (site.sourcePeer) return true;
      return subnet
        ? siteUpstreamHosts(site).some((host) => isIpv4InCidr(host, subnet, { excludeCidrHost: true }))
        : false;
    });
  }
  if (!wgConfig) return [];
  const activePeerNames = new Set(wgConfig.peers.map((peer) => peer.name));
  const activePeerIps = allWgPeerIps(wgConfig);
  const subnet = wgConfig.interface.address;
  return caddyConfig.sites.filter((site) => {
    if (site.kind !== 'proxy') return false;
    if (site.sourcePeer && !activePeerNames.has(site.sourcePeer)) return true;
    if (!subnet) return false;
    return siteUpstreamHosts(site).some(
      (host) => isIpv4InCidr(host, subnet, { excludeCidrHost: true }) && !activePeerIps.has(host),
    );
  });
}

/* ----------------------------------------------------------- 扫描结果结构 */

export type SiteCleanupMode = 'delete' | 'disable' | 'keep';

export interface CleanupOptions {
  deleteForwards: boolean;
  siteMode: SiteCleanupMode;
  cleanHostOps: boolean;
}

export interface PeerDeleteImpact {
  peer: WgPeer;
  forwards: ForwardRule[];
  sites: CaddySite[];
  hostOpsPeer: HostOpsPeerConfig | null;
  forwardConfig: ForwardConfig | null;
  caddyConfig: CaddyConfig | null;
  hostOpsConfig: HostOpsConfig | null;
  warnings: string[];
}

export interface WgUninstallImpact {
  wgConfig: WgConfig | null;
  peers: WgPeer[];
  forwards: ForwardRule[];
  totalForwardsCount: number;
  sites: CaddySite[];
  hostOpsPeers: string[];
  firewallLockout: boolean;
  forwardConfig: ForwardConfig | null;
  caddyConfig: CaddyConfig | null;
  hostOpsConfig: HostOpsConfig | null;
  warnings: string[];
}

export interface PeerUninstallScriptItem {
  peerName: string;
  script: string;
  command: string;
  includesHostOps: boolean;
  unavailableReason: string | null;
  hostOpsWarning: string | null;
}

export interface CleanupExecutionSummary {
  deletedForwards: number;
  deletedSites: number;
  disabledSites: number;
  removedHostOpsPeers: number;
  remainingForwardsCount: number | null;
  fwMessages: string[];
  errors: string[];
}

/* ----------------------------------------------------------- 依赖扫描函数 */

function toReadableError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

async function safeFetchConfig(
  hubId: string,
  app: string,
  label: string,
  warnings: string[],
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchAppConfig(hubId, app);
    return res?.config ?? null;
  } catch (error) {
    warnings.push(`未能读取${label}配置：${toReadableError(error, '请求失败')}`);
    return null;
  }
}

export async function scanPeerDeleteImpact(
  hubId: string,
  peer: WgPeer,
): Promise<PeerDeleteImpact> {
  const warnings: string[] = [];
  const [rawForward, rawCaddy, rawHostOps] = await Promise.all([
    safeFetchConfig(hubId, PORT_FORWARD_APP, '端口转发', warnings),
    safeFetchConfig(hubId, CADDY_SITE_APP, '反代站点', warnings),
    safeFetchConfig(hubId, HOST_OPS_APP, '主机运维', warnings),
  ]);

  const forwardConfig = rawForward ? normalizeForwardConfig(rawForward) : null;
  const caddyConfig = rawCaddy ? normalizeCaddyConfig(rawCaddy) : null;
  const hostOpsConfig = rawHostOps ? normalizeHostOpsConfig(rawHostOps) : null;

  return {
    peer,
    forwards: forwardConfig ? findPeerImpactedForwards(forwardConfig, peer) : [],
    sites: caddyConfig ? findPeerImpactedSites(caddyConfig, peer) : [],
    hostOpsPeer: hostOpsConfig?.peers[peer.name] ?? null,
    forwardConfig,
    caddyConfig,
    hostOpsConfig,
    warnings,
  };
}

export async function scanWgUninstallImpact(
  hubId: string,
  knownWgConfig?: WgConfig | null,
  options?: { checkFirewall?: boolean },
): Promise<WgUninstallImpact> {
  const warnings: string[] = [];
  const [rawWg, rawForward, rawCaddy, rawHostOps, fwCheck] = await Promise.all([
    knownWgConfig ? Promise.resolve(null) : safeFetchConfig(hubId, WIREGUARD_APP, 'WireGuard', warnings),
    safeFetchConfig(hubId, PORT_FORWARD_APP, '端口转发', warnings),
    safeFetchConfig(hubId, CADDY_SITE_APP, '反代站点', warnings),
    safeFetchConfig(hubId, HOST_OPS_APP, '主机运维', warnings),
    options?.checkFirewall === false
      ? Promise.resolve(false)
      : callHostOps(hubId, HOST_OPS_TARGET_SELF, 'fw.show')
          .then((res) => {
            if (!res.ok || !res.data) return false;
            const fw = normalizeFirewallShow(res.data);
            return fw.mode === 'allowlist' && fw.closePublicSsh;
          })
          .catch(() => false),
  ]);

  const wgConfig = knownWgConfig ?? (rawWg ? normalizeWgConfig(rawWg) : null);
  const forwardConfig = rawForward ? normalizeForwardConfig(rawForward) : null;
  const caddyConfig = rawCaddy ? normalizeCaddyConfig(rawCaddy) : null;
  const hostOpsConfig = rawHostOps ? normalizeHostOpsConfig(rawHostOps) : null;

  const forwards =
    forwardConfig && wgConfig ? findWgImpactedForwards(forwardConfig, wgConfig) : [];
  const sites = caddyConfig && wgConfig ? findWgImpactedSites(caddyConfig, wgConfig) : [];
  const hostOpsPeers = hostOpsConfig ? Object.keys(hostOpsConfig.peers) : [];

  return {
    wgConfig,
    peers: wgConfig?.peers ?? [],
    forwards,
    totalForwardsCount: forwardConfig?.forwards.length ?? 0,
    sites,
    hostOpsPeers,
    firewallLockout: fwCheck,
    forwardConfig,
    caddyConfig,
    hostOpsConfig,
    warnings,
  };
}

/* ----------------------------------------------------------- 脚本合并与预取 */

/**
 * 将 host-ops 卸载脚本与 WireGuard Peer 卸载脚本合并为单份幂等脚本：
 * 先在子 shell 里清理 host-ops（失败不阻断），再停用 WG 接口并清理私钥配置。
 */
export function combinePeerUninstallScripts(wgScript: string, hostOpsScript: string): string {
  const cleanWg = wgScript.trim();
  const cleanOps = hostOpsScript.trim();
  if (!cleanWg) return cleanOps;
  if (!cleanOps) return cleanWg;
  const opsBody = cleanOps.replace(/^#![^\n]*\n/, '').trim();
  const wgBody = cleanWg.replace(/^#![^\n]*\n/, '').trim();
  return [
    '#!/usr/bin/env bash',
    '# khc Peer 完整一键卸载脚本（含主机运维 khc-host + WireGuard）',
    'set -euo pipefail',
    '',
    'echo "[khc-peer] 1/2 清理主机运维接入（khc-host）..."',
    '(',
    opsBody,
    ') || echo "[khc-peer] WARN: khc-host 清理未完全成功，继续清理 WireGuard"',
    '',
    'echo "[khc-peer] 2/2 清理 WireGuard 接口与配置..."',
    wgBody,
    '',
  ].join('\n');
}

export async function issuePeerUninstallBootstrapCommand(
  hubId: string,
  script: string,
): Promise<string> {
  if (!script.trim()) return '';
  const res = await createBootstrapCommand({
    script,
    kind: 'wg-peer',
    nodeId: hubId,
    sudo: true,
  });
  return res.command;
}

/**
 * 在删除 Peer / 卸载 WireGuard **之前** 预取 Peer 端一键卸载脚本。
 * 若该 Peer 同时接入了 host-ops，一并拉取 khc-host 卸载脚本并合并为单条命令。
 */
export async function prefetchPeerUninstallItem(
  hubId: string,
  peer: Pick<WgPeer, 'name' | 'allowedIps'>,
  hostOpsPeer: HostOpsPeerConfig | null,
  options?: { issueBootstrap?: boolean },
): Promise<PeerUninstallScriptItem> {
  let wgScript = '';
  let unavailableReason: string | null = null;
  try {
    const env = await runWireGuardAction(hubId, 'peer_uninstall_script', { peer: peer.name });
    if (env.ok) {
      wgScript = clientConfigText(env);
    } else {
      const code = env.error?.code;
      unavailableReason =
        code === 'not_applied' || code === 'peer_not_found'
          ? '该 Peer 尚未下发到节点，对端机器无需执行 WireGuard 卸载脚本。'
          : env.error?.message || '未能生成 WireGuard 卸载脚本';
    }
  } catch (error) {
    unavailableReason = toReadableError(error, '未能生成 WireGuard 卸载脚本');
  }

  let hostOpsScript = '';
  let hostOpsWarning: string | null = null;
  if (hostOpsPeer) {
    try {
      const host = hostOpsPeer.host || stripCidrHost(peer.allowedIps[0] ?? '');
      const res = await onboardHostOps(hubId, {
        peerId: peer.name,
        host,
        port: hostOpsPeer.port,
        user: hostOpsPeer.user,
      });
      const normalized = res.ok ? normalizeOnboard(res.data) : null;
      hostOpsScript = normalized?.uninstallScript || normalized?.uninstallCommand || '';
      if (!hostOpsScript) {
        hostOpsWarning = res.error?.message || '未能拉取主机运维（khc-host）卸载脚本';
      }
    } catch (error) {
      hostOpsWarning = toReadableError(error, '未能拉取主机运维（khc-host）卸载脚本');
    }
  }

  const combined = combinePeerUninstallScripts(wgScript, hostOpsScript);
  let command = '';
  if (combined && options?.issueBootstrap !== false) {
    try {
      command = await issuePeerUninstallBootstrapCommand(hubId, combined);
    } catch {
      // 引导票据不可用时保留完整脚本展示与下载
    }
  }

  return {
    peerName: peer.name,
    script: combined,
    command,
    includesHostOps: Boolean(hostOpsScript),
    unavailableReason: combined ? null : unavailableReason,
    hostOpsWarning,
  };
}

/**
 * 卸载 WireGuard 前为全部受影响 Peer 预取卸载脚本。
 * 遵循一次性票据约束：最多为 ≤ 5 个 Peer 分别预签发独立短命令，多于 5 个时点击再按需签发。
 */
export async function prefetchWgUninstallPeerItems(
  hubId: string,
  peers: readonly WgPeer[],
  hostOpsConfig: HostOpsConfig | null,
): Promise<PeerUninstallScriptItem[]> {
  if (peers.length === 0) return [];
  const issueBootstrap = peers.length <= 5;
  return Promise.all(
    peers.map((peer) =>
      prefetchPeerUninstallItem(hubId, peer, hostOpsConfig?.peers[peer.name] ?? null, {
        issueBootstrap,
      }),
    ),
  );
}

/* ----------------------------------------------------------- 联动清理执行 */

export async function executeDependencyCleanup(
  hubId: string,
  queryClient: QueryClient,
  target: {
    forwards: readonly ForwardRule[];
    sites: readonly CaddySite[];
    hostOpsPeerNames: readonly string[];
    forwardConfig: ForwardConfig | null;
    caddyConfig: CaddyConfig | null;
    hostOpsConfig: HostOpsConfig | null;
  },
  options: CleanupOptions,
): Promise<CleanupExecutionSummary> {
  const summary: CleanupExecutionSummary = {
    deletedForwards: 0,
    deletedSites: 0,
    disabledSites: 0,
    removedHostOpsPeers: 0,
    remainingForwardsCount: target.forwardConfig?.forwards.length ?? null,
    fwMessages: [],
    errors: [],
  };

  // 1) 端口转发（port-forward / socat）
  if (options.deleteForwards && target.forwards.length > 0 && target.forwardConfig) {
    const dropNames = new Set(target.forwards.map((rule) => rule.name));
    const nextForwards: ForwardConfig = {
      forwards: target.forwardConfig.forwards.filter((rule) => !dropNames.has(rule.name)),
    };
    try {
      const saved = await saveForwardConfig(hubId, nextForwards);
      writeBackAppConfig(queryClient, hubId, saved);
      const env = await runForwardAction(hubId, 'apply');
      const applyErr = forwardEnvelopeError(env, '应用端口转发清理失败');
      if (applyErr) {
        summary.errors.push(`端口转发已保存但下发失败：${applyErr.message}`);
      } else {
        markAppConfigApplied(queryClient, hubId, PORT_FORWARD_APP);
        summary.fwMessages.push(...hostFwMessages(env));
        summary.deletedForwards = target.forwards.length;
        summary.remainingForwardsCount = nextForwards.forwards.length;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
        queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', PORT_FORWARD_APP] }),
      ]);
    } catch (error) {
      summary.errors.push(`清理端口转发失败：${toReadableError(error, '请求失败')}`);
    }
  }

  // 2) 已发布应用 / 反代站点（caddy-site）
  if (options.siteMode !== 'keep' && target.sites.length > 0 && target.caddyConfig) {
    const hitNames = new Set(target.sites.map((site) => site.name));
    const nextSites: CaddyConfig =
      options.siteMode === 'delete'
        ? { sites: target.caddyConfig.sites.filter((site) => !hitNames.has(site.name)) }
        : {
            sites: target.caddyConfig.sites.map((site) =>
              hitNames.has(site.name) ? { ...site, enabled: false } : site,
            ),
          };
    const disabledCount =
      options.siteMode === 'disable'
        ? target.sites.filter((site) => site.enabled).length
        : 0;
    const shouldApply = options.siteMode === 'delete' || disabledCount > 0;
    if (shouldApply) {
      try {
        const saved = await saveCaddyConfig(hubId, nextSites);
        writeBackAppConfig(queryClient, hubId, saved);
        const env = await runCaddyAction(hubId, 'apply');
        if (!env.ok) {
          summary.errors.push(
            `反代站点已保存但下发失败：${envelopeErrorText(env) ?? '应用站点变更失败'}`,
          );
        } else {
          markAppConfigApplied(queryClient, hubId, CADDY_SITE_APP);
          summary.fwMessages.push(...hostFwMessages(env));
          if (options.siteMode === 'delete') summary.deletedSites = target.sites.length;
          else summary.disabledSites = disabledCount;
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', CADDY_SITE_APP] }),
        ]);
      } catch (error) {
        summary.errors.push(`清理反代站点失败：${toReadableError(error, '请求失败')}`);
      }
    }
  }

  // 3) 主机运维（host-ops.peers）
  if (options.cleanHostOps && target.hostOpsPeerNames.length > 0 && target.hostOpsConfig) {
    const dropSet = new Set(target.hostOpsPeerNames);
    const remainingPeers: Record<string, HostOpsPeerConfig> = {};
    let removed = 0;
    for (const [name, value] of Object.entries(target.hostOpsConfig.peers)) {
      if (dropSet.has(name)) removed += 1;
      else remainingPeers[name] = value;
    }
    if (removed > 0) {
      try {
        const res = await applyHostOpsConfig(hubId, { peers: remainingPeers });
        if (!res.ok) {
          summary.errors.push(
            `清理主机运维 Peer 记录失败：${res.error?.message ?? res.error?.code ?? '请求失败'}`,
          );
        } else {
          summary.removedHostOpsPeers = removed;
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', HOST_OPS_APP] }),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'host-ops'] }),
        ]);
      } catch (error) {
        summary.errors.push(`清理主机运维 Peer 记录失败：${toReadableError(error, '请求失败')}`);
      }
    }
  }

  return summary;
}
