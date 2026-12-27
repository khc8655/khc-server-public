import type {
  AppApplyError,
  AppConfig,
  Certificate,
  NodeAccessMode,
  NodeOpenPortItem,
  PreferredRoute,
  Revision,
  Setting,
  SshKey,
  Tunnel,
} from '@khc/contracts';
import type { AppSummaryCounts } from '../lib/node-summary';

/** 仓库内部使用的节点记录：包含加密 token，绝不直接出网 */
export interface StoredNode {
  id: string;
  name: string;
  endpoint: string;
  tunnelEndpoint: string | null;
  liveEndpoint: string | null;
  /** 面板代建 DNS 选定的域名；未绑定为 null */
  domain: string | null;
  /** 接入方式（存量行由 mapStoredNode 按 endpoint/preferredRoute 推导） */
  accessMode: NodeAccessMode;
  /** 引用的全局隧道 id */
  tunnelId: string | null;
  /** 允许明文 http 入口 */
  allowInsecure: boolean;
  preferredRoute: PreferredRoute;
  tokenEnc: string;
  /** D-2/T2.2：rev epoch（纪元），创建时生成；节点重建/恢复时换新值（公开 API 不回显） */
  revEpoch: string;
  expiresAt: string | null;
  location: string | null;
  provider: string | null;
  openPorts: NodeOpenPortItem[];
  tlsCertId: string | null;
  lastSeenAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewNode {
  name: string;
  endpoint: string;
  tunnelEndpoint?: string | null;
  liveEndpoint?: string | null;
  /** 选用已有解析记录时直接写入；未选则为空 */
  domain?: string | null;
  accessMode?: NodeAccessMode;
  tunnelId?: string | null;
  allowInsecure?: boolean;
  preferredRoute?: PreferredRoute;
  expiresAt?: string | null;
  location?: string | null;
  provider?: string | null;
  openPorts?: NodeOpenPortItem[];
  tlsCertId?: string | null;
  tokenEnc: string;
}

export interface NodePatch {
  name?: string;
  endpoint?: string;
  tunnelEndpoint?: string | null;
  liveEndpoint?: string | null;
  domain?: string | null;
  accessMode?: NodeAccessMode;
  tunnelId?: string | null;
  allowInsecure?: boolean;
  preferredRoute?: PreferredRoute;
  tokenEnc?: string;
  expiresAt?: string | null;
  location?: string | null;
  provider?: string | null;
  openPorts?: NodeOpenPortItem[];
  tlsCertId?: string | null;
  lastSeenAt?: number | null;
}

export interface NodeRepo {
  list(): Promise<StoredNode[]>;
  get(id: string): Promise<StoredNode | null>;
  create(input: NewNode): Promise<StoredNode>;
  update(id: string, patch: NodePatch): Promise<StoredNode | null>;
  touchLastSeenBatch?(ids: string[], at: number): Promise<void>;
  backfillGeoIfEmpty?(id: string, patch: { location?: string; provider?: string }): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export interface AppConfigRecord extends AppConfig {
  nodeId: string;
  secretsEnc: string | null;
}

/** 摘要派生用的最小投影：只保留 nodeId / app / config，不带 secrets 与 rev 元数据 */
export interface AppConfigSummaryRow {
  nodeId: string;
  app: string;
  config: Record<string, unknown>;
}

/** 摘要读取的最小投影：summary 只含模式与计数，不含 config / secrets */
export interface AppSummaryRow {
  nodeId: string;
  app: string;
  summary: AppSummaryCounts;
}

export interface PutAppConfigInput {
  config: Record<string, unknown>;
  schemaVersion: number;
  note?: string;
  actor: string;
  /** 可选乐观锁：传入时由仓库在单次批处理内原子校验 rev，不符抛 409 Conflict（#233）。 */
  baseRev?: number;
  /** 可选审计条目：支持批处理的仓库（D1）与写入同批落库，减少一次串行往返（#233）。 */
  audit?: AuditEntry;
}

export interface RevisionRecord extends Revision {
  nodeId: string;
}

export interface AppConfigRepo {
  listByNode(nodeId: string): Promise<AppConfigRecord[]>;
  /**
   * 全部配置行的最小投影（GET /nodes 摘要派生用）：分页读取，避免 D1 单次
   * 1000 行上限导致静默截断；只解密摘要需要的 config_json，不读取 secrets_enc。
   * 仅作 summary_json 为 NULL 时的兜底（旧版本 Worker 写入的行）。
   */
  listForSummary(): Promise<AppConfigSummaryRow[]>;
  /**
   * 摘要读取（GET /nodes 与 GET /nodes/:id）：优先读 app_configs.summary_json，
   * 零解密；存在 NULL 行（旧版本 Worker 写入/尚未回填）时整批回退到
   * listForSummary()/listByNode() 解密派生。
   */
  listSummaries(nodeId?: string): Promise<AppSummaryRow[]>;
  get(nodeId: string, app: string): Promise<AppConfigRecord | null>;
  /** 写入新配置：rev = 当前最大 rev + 1，同时落一条 revisions */
  put(nodeId: string, app: string, input: PutAppConfigInput): Promise<AppConfigRecord>;
  /** 标记仓库的 put() 是否已原生支持在同批中处理 input.baseRev 与 input.audit。 */
  readonly supportsAtomicPutAudit?: boolean;
  setAppliedRev(nodeId: string, app: string, rev: number | null): Promise<void>;
  markApplied?(nodeId: string, app: string, rev: number): Promise<void>;
  /** 与审计日志合并为单次 db.batch 写入（#233）。 */
  markAppliedWithAudit?(nodeId: string, app: string, rev: number, audit: AuditEntry): Promise<void>;
  /** 清空某个节点某应用的配置与修订历史（仅面板库，用于彻底重置）。 */
  delete(nodeId: string, app: string): Promise<boolean>;
  /** D6：写入/清除最近一次 apply 失败摘要 */
  setLastApplyError(nodeId: string, app: string, error: AppApplyError | null): Promise<void>;
  listRevisions(nodeId: string, app: string): Promise<RevisionRecord[]>;
  getRevision(nodeId: string, app: string, rev: number): Promise<RevisionRecord | null>;
}

export interface AuditEntry {
  actor: string;
  nodeId?: string | null;
  app?: string | null;
  action: string;
  detail?: Record<string, unknown>;
}

export interface AuditRecord {
  id: number;
  at: number;
  actor: string | null;
  nodeId: string | null;
  app: string | null;
  action: string | null;
  detail?: Record<string, unknown> | null;
}

export interface AuditRepo {
  log(entry: AuditEntry): Promise<void>;
  /** 最近操作（只读；用于节点概况最小版）。 */
  list(input?: { nodeId?: string | null; limit?: number }): Promise<AuditRecord[]>;
}


// ---------------------------------------------------------------------------
// C3：证书库 / 全局设置
// ---------------------------------------------------------------------------

export interface CertificateAcmeMeta {
  provider: string;
  credentialKey: string;
  ca: string | null;
  keyType: 'rsa' | 'ec' | null;
}

export function isCertificateRenewable(cert: {
  sourceNodeId: string | null;
  acmeProvider?: string | null;
  acmeCredentialKey?: string | null;
}): boolean {
  if (!cert.acmeProvider || !cert.acmeCredentialKey) return false;
  if (cert.acmeProvider === 'cf-dns01') return true;
  return Boolean(cert.sourceNodeId);
}

export interface CertificateRecord extends Certificate {
  certPemEnc: string;
  keyPemEnc: string;
}

export interface NewCertificate {
  name: string;
  domains: string[];
  issuer: string;
  notAfter: number | null;
  certPem: string;
  keyPem: string;
  sourceNodeId: string | null;
  acme?: CertificateAcmeMeta | null;
  autoSync?: boolean;
}

export interface UpdateCertificate {
  certPem: string;
  keyPem: string;
  notAfter?: number | null;
  domains?: string[];
  issuer?: string;
}

export interface CertificateMaterial {
  id: string;
  domains: string[];
  certPem: string;
  keyPem: string;
}

export interface CertificateRepo {
  list(): Promise<Certificate[]>;
  get(id: string): Promise<CertificateRecord | null>;
  create(input: NewCertificate): Promise<Certificate>;
  /** 续期成功后替换材料（名称/来源节点/ACME 元数据保持不变）。 */
  update(id: string, input: UpdateCertificate): Promise<Certificate | null>;
  /** 切换续期后自动同步开关。 */
  setAutoSync(id: string, autoSync: boolean): Promise<Certificate | null>;
  /** 解密后的 PEM/KEY；供 Worker 解析 $cert 引用与管理员导出 */
  material(id: string): Promise<CertificateMaterial | null>;
  /** 批量按 ID 查询并解密证书材料（单次 IN 查询，#233）。 */
  materialsByIds?(ids: string[]): Promise<Map<string, CertificateMaterial>>;
  remove(id: string): Promise<boolean>;
}

export interface SettingRecord extends Setting {
  valueEnc: string;
}

export interface SettingsRepo {
  list(): Promise<Setting[]>;
  /** 解密后的 JSON 值；不存在返回 null */
  getValue(key: string): Promise<unknown | null>;
  /** 批量按 key 读取并解密设置（单次 IN 查询，#233）。 */
  getValues?(keys: string[]): Promise<Map<string, unknown>>;
  put(key: string, value: unknown): Promise<Setting>;
  remove(key: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// P4 / ADR-0024：全局 SSH 密钥库（支持生成密钥对与可选托管加密私钥）
// ---------------------------------------------------------------------------

export interface NewSshKey {
  name: string;
  publicKey: string;
  fingerprint: string;
  comment: string | null;
  privateKey?: string | null;
}

export interface SshKeyRepo {
  list(): Promise<SshKey[]>;
  get(id: string): Promise<SshKey | null>;
  findByFingerprint(fingerprint: string): Promise<SshKey | null>;
  create(input: NewSshKey): Promise<SshKey>;
  getPrivateKey(id: string): Promise<{ sshKey: SshKey; privateKey: string } | null>;
  rename(id: string, name: string): Promise<SshKey | null>;
  remove(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// PR1：全局隧道配置（只存配置，不做 Cloudflare Tunnel CRUD）
// ---------------------------------------------------------------------------

/** Cloudflare 侧引用（ADR-0026）：面板建 / 导入的隧道才有；手工填 Token 的旧行全为 null。 */
export interface TunnelCfRefs {
  cfTunnelId: string | null;
  cfAccountId: string | null;
  /** 「设置 → Cloudflare」凭据 id，清理时用它的 Token */
  credentialId: string | null;
  zoneId: string | null;
  /** 面板代建的 CNAME 记录 id（导入的隧道为 null，清理时不删 DNS） */
  dnsRecordId: string | null;
}

export interface TunnelRecord extends Tunnel, TunnelCfRefs {
  tokenEnc: string;
}

export interface NewTunnel extends Partial<TunnelCfRefs> {
  name: string;
  hostname: string;
  originPort: number;
  tokenEnc: string;
}

export interface TunnelPatch {
  name?: string;
  hostname?: string;
  originPort?: number;
  tokenEnc?: string;
}

export interface TunnelRepo {
  list(): Promise<TunnelRecord[]>;
  get(id: string): Promise<TunnelRecord | null>;
  create(input: NewTunnel): Promise<TunnelRecord>;
  update(id: string, patch: TunnelPatch): Promise<TunnelRecord | null>;
  remove(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// R1：全局应用清单（只读仓库内置清单；运行时不再读写 D1 app_manifests 表）
// ---------------------------------------------------------------------------

export interface AppManifestRepo {
  list(): Promise<import('@khc/contracts').AppManifest[]>;
  get(id: string): Promise<import('@khc/contracts').AppManifest | null>;
}

// ---------------------------------------------------------------------------
// ADR-0025：短期一键引导脚手架票据
// ---------------------------------------------------------------------------

export interface NewBootstrapTicket {
  tokenHash: string;
  nodeId?: string | null;
  kind: string;
  script: string;
  expiresAt: number;
  maxUses?: number;
}

export interface CreatedBootstrapTicket {
  id: string;
  expiresAt: number;
}

export interface RedeemedBootstrapTicket {
  id: string;
  nodeId: string | null;
  kind: string;
  script: string;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
}

export interface BootstrapTicketRepo {
  create(input: NewBootstrapTicket): Promise<CreatedBootstrapTicket>;
  redeem(tokenHash: string, nowSecValue: number): Promise<RedeemedBootstrapTicket | null>;
  revokeByNode(nodeId: string, kinds?: readonly string[]): Promise<number>;
  purgeExpired(nowSecValue: number): Promise<void>;
}
