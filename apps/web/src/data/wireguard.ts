/**
 * WireGuard 应用数据层：配置读写、动作调用、/state 运行时状态解析。
 * 页面只能通过这里访问 API；私钥只在导出/换钥流程中短暂展示，不进入列表状态。
 */
import { queryOptions } from '@tanstack/react-query';
import {
  agentEnvelopeSchema,
  deleteAppConfigResponseSchema,
  type AgentEnvelope,
  type AppConfig,
  type DeleteAppConfigResponse,
  type Node,
  type ResultCard,
} from '@khc/contracts';
import { apiRequest } from './client';
import { fetchAppConfig, saveAppConfig } from './apps';
import { fetchHubState } from './hubs';

export const WIREGUARD_APP = 'wireguard';

export interface WgInterface {
  name: string;
  address: string;
  listenPort: number;
  privateKey: string;
  publicKey: string;
  mtu: number;
  extIface: string;
  publicEndpoint: string;
  postUp: string;
  postDown: string;
}

/**
 * Peer 可达范围（2026-11-16 U3）：
 * - `hub`：只能与 Hub 通（新建 Peer 的默认值）
 * - `peers`：Hub + 指定 Peer（见 `reachPeers`，双向可通）
 * - `all`：Hub + 所有 Peer（**存量 Peer 的兼容值**，见 N-6）
 *
 * 服务端强制执行：适配器渲染 `wg0→wg0` 的 FORWARD 规则，不完全依赖客户端 AllowedIPs。
 */
export type WgPeerReach = 'hub' | 'peers' | 'all';

/**
 * 出网方式（2026-11-16 U3）：
 * - `internal`：只有面板配置的业务走 wg，Peer 原有公网网络不动（默认）
 * - `all`：全部流量走 Hub —— **有公网 SSH 断开的真实风险**，
 *   见 `docs/verification/2026-11-16/ui-polish-u3-rollback.md` §1
 */
export type WgPeerEgress = 'internal' | 'all';

export interface WgPeer {
  name: string;
  publicKey: string;
  privateKey: string;
  allowedIps: string[];
  keepalive: number;
  endpoint: string | null;
  enabled: boolean;
  /**
   * 可达范围。**字段缺省时按 `all` 处理**（N-6）：存量 Peer 是「全体互通」的，
   * 不能因为新字段缺失就把它们的连通性掐掉。
   */
  reach?: WgPeerReach;
  /** `reach === 'peers'` 时的互通对象（Peer 名）；其它取值下忽略。 */
  reachPeers?: string[];
  /** 出网方式。字段缺省时按 `internal` 处理（保持 Peer 原有网络）。 */
  egress?: WgPeerEgress;
}

export interface WgConfig {
  interface: WgInterface;
  peers: WgPeer[];
}

export interface WgPeerRuntime {
  name: string;
  publicKey: string;
  allowedIps: string[];
  enabled: boolean;
  endpoint: string | null;
  latestHandshake: number;
  online: boolean;
  rx: number;
  tx: number;
  keepalive: number;
}

export interface WgRotation {
  peer: string;
  interface: string;
  state: 'pending' | 'cutover' | 'expired' | string;
  oldPublicKey: string;
  newPublicKey: string;
  allowedIps: string[];
  startedAt: number;
  cutoverAt: number | null;
  graceUntil: number | null;
  expiredAt: number | null;
  expiresAt: number;
  latestHandshake: number;
  online: boolean;
}

export interface WgStatus {
  installed: boolean;
  missingDeps: string[];
  running: boolean;
  interface: string | null;
  /** 节点 /etc/wireguard 是否存在；旧 Agent 未上报时为 null。 */
  confDirPresent: boolean | null;
  /** 节点 /etc/wireguard 在 Agent 沙箱内是否可写；旧 Agent 未上报时为 null。 */
  confDirWritable: boolean | null;
  peers: WgPeerRuntime[];
  rotations: WgRotation[];
}

export interface WgConfigState {
  config: WgConfig;
  rev: number | null;
  appliedRev: number | null;
  exists: boolean;
  /** 期望模式（与后端 desiredMode 同口径）：无 wireguard 配置行→null，禁用→caddy */
  mode: 'wg' | 'caddy' | null;
}

export interface WgRuntime {
  reachable: boolean;
  error: string | null;
  status: WgStatus | null;
}

export type WgActionName =
  | 'plan'
  | 'apply'
  | 'client_config'
  | 'peer_install_script'
  | 'peer_uninstall_script'
  | 'rotate_peer'
  | 'confirm_rotation'
  | 'cancel_rotation'
  | 'install'
  | 'uninstall';

export interface WgEnvelope extends AgentEnvelope {
  /** 兼容 Agent 顶层 cards；生产环境 Worker 已归一化到 result.cards */
  cards?: ResultCard[];
  rotation?: WgRotation;
  state?: string;
  peer?: string;
  /** 只读/换钥动作返回的客户端私钥（U4：面板可重复查看，仅管理员可见） */
  client?: { privateKey?: string };
}

export const DEFAULT_WG_INTERFACE: WgInterface = {
  name: 'khc0',
  address: '10.99.0.1/24',
  listenPort: 51820,
  privateKey: '',
  publicKey: '',
  mtu: 1420,
  extIface: '',
  publicEndpoint: '',
  postUp: '',
  postDown: '',
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

const PEER_REACH_VALUES: ReadonlySet<string> = new Set<WgPeerReach>(['hub', 'peers', 'all']);
const PEER_EGRESS_VALUES: ReadonlySet<string> = new Set<WgPeerEgress>(['internal', 'all']);

function normalizeWgPeer(item: unknown): WgPeer {
  const peer = asRecord(item);
  const reach =
    typeof peer.reach === 'string' && PEER_REACH_VALUES.has(peer.reach)
      ? (peer.reach as WgPeerReach)
      : undefined;
  const reachPeers = Array.isArray(peer.reachPeers) ? asStringList(peer.reachPeers) : undefined;
  const egress =
    typeof peer.egress === 'string' && PEER_EGRESS_VALUES.has(peer.egress)
      ? (peer.egress as WgPeerEgress)
      : undefined;
  const normalized: WgPeer = {
    name: asString(peer.name),
    publicKey: asString(peer.publicKey),
    privateKey: asString(peer.privateKey),
    allowedIps: asStringList(peer.allowedIps),
    keepalive: asNumber(peer.keepalive, 25),
    endpoint: typeof peer.endpoint === 'string' ? peer.endpoint : null,
    enabled: asBoolean(peer.enabled, true),
  };
  // 未显式配置时保持 undefined，沿用 N-6 对存量 Peer「全体互通 / 仅内网」的兼容默认。
  if (reach !== undefined) normalized.reach = reach;
  if (reachPeers !== undefined) normalized.reachPeers = reachPeers;
  if (egress !== undefined) normalized.egress = egress;
  return normalized;
}

/** D1 里的原始 config → 稳定结构；缺失字段落回适配器默认值。 */
export function normalizeWgConfig(raw: Record<string, unknown> | null | undefined): WgConfig {
  const source = asRecord(raw);
  const iface = asRecord(source.interface);
  const interfaceConfig: WgInterface = {
    name: asString(iface.name, DEFAULT_WG_INTERFACE.name) || DEFAULT_WG_INTERFACE.name,
    address: asString(iface.address, DEFAULT_WG_INTERFACE.address) || DEFAULT_WG_INTERFACE.address,
    listenPort: asNumber(iface.listenPort, DEFAULT_WG_INTERFACE.listenPort),
    privateKey: asString(iface.privateKey),
    publicKey: asString(iface.publicKey),
    mtu: asNumber(iface.mtu, DEFAULT_WG_INTERFACE.mtu),
    extIface: asString(iface.extIface, DEFAULT_WG_INTERFACE.extIface),
    publicEndpoint: asString(iface.publicEndpoint),
    postUp: asString(iface.postUp),
    postDown: asString(iface.postDown),
  };

  const peers = Array.isArray(source.peers)
    ? source.peers.map(normalizeWgPeer).filter((peer) => peer.name.length > 0)
    : [];

  return { interface: interfaceConfig, peers };
}

function parsePeerRuntime(value: unknown): WgPeerRuntime | null {
  const peer = asRecord(value);
  const name = asString(peer.name);
  if (!name) return null;
  return {
    name,
    publicKey: asString(peer.publicKey),
    allowedIps: asStringList(peer.allowedIps),
    enabled: asBoolean(peer.enabled, true),
    endpoint: typeof peer.endpoint === 'string' ? peer.endpoint : null,
    latestHandshake: asNumber(peer.latestHandshake),
    online: asBoolean(peer.online),
    rx: asNumber(peer.rx),
    tx: asNumber(peer.tx),
    keepalive: asNumber(peer.keepalive),
  };
}

function parseRotation(value: unknown): WgRotation | null {
  const rotation = asRecord(value);
  const peer = asString(rotation.peer);
  if (!peer) return null;
  return {
    peer,
    interface: asString(rotation.interface),
    state: asString(rotation.state, 'pending'),
    oldPublicKey: asString(rotation.oldPublicKey),
    newPublicKey: asString(rotation.newPublicKey),
    allowedIps: asStringList(rotation.allowedIps),
    startedAt: asNumber(rotation.startedAt),
    cutoverAt: asNullableNumber(rotation.cutoverAt),
    graceUntil: asNullableNumber(rotation.graceUntil),
    expiredAt: asNullableNumber(rotation.expiredAt),
    expiresAt: asNumber(rotation.expiresAt),
    latestHandshake: asNumber(rotation.latestHandshake),
    online: asBoolean(rotation.online),
  };
}

/** 从 /state 的 adapters[] 中取 wireguard 的 status；未上报时返回 null。 */
export function parseWireGuardStatus(
  adapters: readonly { name: string; status?: Record<string, unknown> }[] | undefined,
): WgStatus | null {
  const adapter = adapters?.find((item) => item.name === WIREGUARD_APP);
  if (!adapter) return null;
  const status = asRecord(adapter.status);
  const peers = Array.isArray(status.peers)
    ? status.peers.map(parsePeerRuntime).filter((peer): peer is WgPeerRuntime => peer !== null)
    : [];
  const rotations = Array.isArray(status.rotations)
    ? status.rotations.map(parseRotation).filter((item): item is WgRotation => item !== null)
    : [];
  return {
    installed: asBoolean(status.installed),
    missingDeps: asStringList(status.missingDeps),
    running: asBoolean(status.running),
    interface: typeof status.interface === 'string' ? status.interface : null,
    confDirPresent: typeof status.confDirPresent === 'boolean' ? status.confDirPresent : null,
    confDirWritable: typeof status.confDirWritable === 'boolean' ? status.confDirWritable : null,
    peers,
    rotations,
  };
}

/** 安装任务结果是否预约了 khc-agent 沙箱重启以刷新 /etc/wireguard 写入权限。 */
export function isSandboxRefreshScheduled(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      (result as Record<string, unknown>).sandboxRefreshScheduled === true,
  );
}

/** 等待 Agent 延迟重启完成并重新拉取状态（最多重试数次吸收短断连窗口）。 */
export async function waitForSandboxRefresh(
  refresh: () => Promise<unknown>,
  isReady: () => boolean,
  options: { initialDelayMs?: number; retryDelayMs?: number; maxAttempts?: number } = {},
): Promise<void> {
  const initialDelayMs = options.initialDelayMs ?? 3_200;
  const retryDelayMs = options.retryDelayMs ?? 1_500;
  const maxAttempts = options.maxAttempts ?? 5;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (initialDelayMs > 0) await sleep(initialDelayMs);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await refresh();
      lastError = null;
      if (isReady()) return;
    } catch (error) {
      lastError = error;
    }
    if (attempt + 1 < maxAttempts && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }
  if (lastError !== null) throw lastError;
}

/* ---------------------------------------------------------------- queries */

/** 与 AppPage 共用缓存键，select 出 WireGuard 专用结构（含 rev/appliedRev）。 */
export const wireGuardConfigQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps', WIREGUARD_APP],
    queryFn: () => fetchAppConfig(hubId, WIREGUARD_APP),
    select: (data: AppConfig | null): WgConfigState => ({
      config: normalizeWgConfig(data?.config ?? null),
      rev: data?.rev ?? null,
      appliedRev: data?.appliedRev ?? null,
      exists: Boolean(data),
      mode: data ? (data.config.enabled === false ? 'caddy' : 'wg') : null,
    }),
    staleTime: 60_000,
    enabled: Boolean(hubId),
  });

/* ---------------------------------------------------------------- queries */

export async function saveWireGuardConfig(
  hubId: string,
  config: WgConfig,
  options?: { baseRev?: number },
): Promise<AppConfig> {
  return saveAppConfig(
    hubId,
    WIREGUARD_APP,
    config as unknown as Record<string, unknown>,
    undefined,
    options,
  );
}

export async function deleteWireGuardConfig(hubId: string): Promise<DeleteAppConfigResponse> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${WIREGUARD_APP}`,
    { method: 'DELETE' },
  );
  return deleteAppConfigResponseSchema.parse(body);
}

export async function runWireGuardAction(
  hubId: string,
  action: WgActionName,
  params: Record<string, unknown> = {},
): Promise<WgEnvelope> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${WIREGUARD_APP}/${action}`,
    { method: 'POST', body: JSON.stringify({ params }) },
  );
  return agentEnvelopeSchema.parse(body) as WgEnvelope;
}

export function clientConfigText(envelope: WgEnvelope): string {
  return envelope.result?.cards?.[0]?.value ?? envelope.cards?.[0]?.value ?? '';
}

export function clientPrivateKey(envelope: WgEnvelope): string {
  return envelope.client?.privateKey ?? '';
}

/* ---------------------------------------------------------------- helpers */

/** 更新或插入一个 peer（按 previousName 匹配原位置，名称可改）。 */
export function upsertPeer(config: WgConfig, peer: WgPeer, previousName?: string): WgConfig {
  const target = previousName ?? peer.name;
  const index = config.peers.findIndex((item) => item.name === target);
  const peers = [...config.peers];
  if (index >= 0) {
    peers[index] = peer;
  } else {
    peers.push(peer);
  }
  return { ...config, peers };
}

export function removePeer(config: WgConfig, name: string): WgConfig {
  return { ...config, peers: config.peers.filter((peer) => peer.name !== name) };
}

export function setPeerEnabled(config: WgConfig, name: string, enabled: boolean): WgConfig {
  return {
    ...config,
    peers: config.peers.map((peer) => (peer.name === name ? { ...peer, enabled } : peer)),
  };
}

/** 目标节点里可用的 Peer 名称：重名时追加 -2、-3…（保持 32 字符上限）。 */
export function uniquePeerName(config: WgConfig, name: string): string {
  const used = new Set(config.peers.map((peer) => peer.name));
  if (!used.has(name)) return name;
  const base = name.slice(0, 28);
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-copy`;
}

/**
 * 跨节点迁移：在目标节点生成一个新的 Peer 条目。
 * 密钥留空（由目标节点 apply 时现场生成），地址从目标网段重新分配，不复用源节点密钥。
 */
export function migrationPeer(config: WgConfig, source: WgPeer): WgPeer {
  return {
    name: uniquePeerName(config, source.name),
    publicKey: '',
    privateKey: '',
    allowedIps: [nextPeerAddress(config)],
    keepalive: source.keepalive,
    endpoint: null,
    enabled: source.enabled,
  };
}

/** 下一个可用的客户端 /32 地址（从接口网段顺序分配）。 */
export function nextPeerAddress(config: WgConfig): string {
  const base = config.interface.address.split(',')[0]?.trim() ?? '';
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/\d{1,2}$/.exec(base);
  if (!match) return '10.99.0.2/32';
  const [, a, b, c, d] = match;
  const prefix = `${a}.${b}.${c}`;
  const used = new Set<number>();
  for (const peer of config.peers) {
    for (const ip of peer.allowedIps) {
      const peerMatch = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})/.exec(ip.trim());
      if (peerMatch && peerMatch[1] === prefix) {
        used.add(Number(peerMatch[2]));
      }
    }
  }
  let candidate = Number(d) + 1;
  while (used.has(candidate) && candidate < 254) candidate += 1;
  if (candidate >= 254) {
    candidate = 2;
    while (used.has(candidate) && candidate < 254) candidate += 1;
  }
  return `${prefix}.${candidate}/32`;
}

export function splitAllowedIps(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isIpv4Address(value: string): boolean {
  const parts = value.split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

function isIpv6Address(value: string): boolean {
  if (!value.includes(':')) return false;
  try {
    // URL 解析器对 IPv6 做完整的结构校验（::、缩写、嵌入 IPv4 都覆盖）。
    return new URL(`http://[${value}]/`).hostname.startsWith('[');
  } catch {
    return false;
  }
}

/** IPv4/IPv6 地址或 CIDR：只做结构与前缀范围校验，不判断网段是否有意义。 */
export function isValidCidr(value: string): boolean {
  const parts = value.split('/');
  if (parts.length > 2) return false;
  const address = parts[0] ?? '';
  const prefix = parts[1];
  if (!address) return false;
  const isV6 = address.includes(':');
  if (!isIpv4Address(address) && !isIpv6Address(address)) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (isV6 ? 128 : 32);
}

export interface DerivedPublicEndpoint {
  value: string;
  host: string;
  source: 'ip' | 'domain' | null;
}

const IPV4_LITERAL_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const ENDPOINT_HOST_PORT_RE = /^(\[[^\]]+\]|[^:\s]+):(\d+)$/;

function normalizeProbedPublicIp(probedPublicIp: string | null | undefined): string {
  const raw = (probedPublicIp ?? '').trim().replace(/^\[|\]$/g, '');
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') return '';
  if (!isIpv4Address(raw) && !isIpv6Address(raw)) return '';
  return raw;
}

/**
 * 推导默认的 WireGuard 公网地址（`<host>:<listenPort>`）：
 * - `ip` 模式优先取 `node.endpoint` 解析出的字面量 IP，缺失时回落 `probedPublicIp`；
 * - 其他模式（`domain` / `tunnel`）优先取实测公网 IP `probedPublicIp`（避开 Cloudflare 橙云/隧道不转发 UDP）；
 * - 无实测公网 IP 时，`domain` 模式回退域名、`tunnel` 模式返回空由用户手填；
 * - 过滤环回地址（localhost / 127.0.0.1 / ::1）；IPv6 自动加方括号。
 */
export function deriveDefaultPublicEndpoint(
  node: Pick<Node, 'accessMode' | 'endpoint' | 'domain'> | null | undefined,
  listenPort: number | null,
  probedPublicIp?: string | null,
): DerivedPublicEndpoint {
  const empty: DerivedPublicEndpoint = { value: '', host: '', source: null };
  if (
    !node ||
    listenPort === null ||
    !Number.isInteger(listenPort) ||
    listenPort < 1 ||
    listenPort > 65535
  ) {
    return empty;
  }

  let parsedHost = '';
  try {
    parsedHost = new URL(node.endpoint).hostname.trim();
  } catch {
    if (node.accessMode === 'domain') {
      parsedHost = (node.domain ?? '').trim();
    }
  }
  const cleanParsedHost = parsedHost.replace(/^\[|\]$/g, '');
  const probedIp = normalizeProbedPublicIp(probedPublicIp);

  if (node.accessMode === 'ip') {
    const rawHost = cleanParsedHost || probedIp;
    if (!rawHost) return empty;
    const lower = rawHost.toLowerCase();
    if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') {
      return empty;
    }
    const host = rawHost.includes(':') ? `[${rawHost}]` : rawHost;
    const isLiteralIp = rawHost.includes(':') || IPV4_LITERAL_RE.test(rawHost);
    return {
      value: `${host}:${listenPort}`,
      host,
      source: isLiteralIp ? 'ip' : 'domain',
    };
  }

  if (probedIp) {
    const host = probedIp.includes(':') ? `[${probedIp}]` : probedIp;
    return {
      value: `${host}:${listenPort}`,
      host,
      source: 'ip',
    };
  }

  if (node.accessMode === 'tunnel') {
    return empty;
  }

  if (!cleanParsedHost) return empty;
  const lower = cleanParsedHost.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') {
    return empty;
  }

  const host = cleanParsedHost.includes(':') ? `[${cleanParsedHost}]` : cleanParsedHost;
  const isLiteralIp = cleanParsedHost.includes(':') || IPV4_LITERAL_RE.test(cleanParsedHost);
  return {
    value: `${host}:${listenPort}`,
    host,
    source: isLiteralIp ? 'ip' : 'domain',
  };
}

/**
 * 监听端口变更时联动更新公网地址端口：
 * - 自动填入状态（`endpointAuto`）且存在 `autoHost`：直接生成 `${autoHost}:${nextPort}`。
 * - 手动填入值若仍形如 `host:${prevPort}`，同步把尾部端口替换为 `nextPort`；其他自定义端口保持不动。
 */
export function syncPublicEndpointPort(
  currentEndpoint: string,
  prevPort: number | null,
  nextPort: number | null,
  autoHost: string,
  endpointAuto: boolean,
): string {
  if (
    nextPort === null ||
    !Number.isInteger(nextPort) ||
    nextPort < 1 ||
    nextPort > 65535
  ) {
    return currentEndpoint;
  }
  if (endpointAuto && autoHost) {
    return `${autoHost}:${nextPort}`;
  }
  if (prevPort === null) return currentEndpoint;
  const match = currentEndpoint.trim().match(ENDPOINT_HOST_PORT_RE);
  if (match && Number(match[2]) === prevPort) {
    return `${match[1]}:${nextPort}`;
  }
  return currentEndpoint;
}
