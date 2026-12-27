import { z } from 'zod';
import { appManifestDefinitionV2Schema } from './manifest-v2';

// ---------------------------------------------------------------------------
// 基础
// ---------------------------------------------------------------------------

/** 当前 API 主版本，出现在 /api/v1 路径与 version 响应中 */
export const API_VERSION = 'v1' as const;

/** 服务名，用于探活/版本响应的强校验 */
export const SERVICE_NAME = 'khc-server' as const;

/**
 * 域名模式下 Agent 监听端口的默认值。
 *
 * 不用 443：443 是备案/端口策略盯得最紧的一条，还要留给 Caddy 与 ACME 的 TLS-ALPN-01
 * 校验（校验必须临时占 443）。2053 在 Cloudflare 可代理的 HTTPS 端口白名单里，橙云也能走。
 * 面板表单默认值与 API「只给 domain」时的 endpoint 推导共用这一个值，避免两处默认打架。
 */
export const DEFAULT_DOMAIN_PORT = 2053;

/** 统一错误格式：{"error":{"code","message","fields?"}} */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    fields: z.record(z.string(), z.string()).optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const okResponseSchema = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof okResponseSchema>;

/**
 * 构建标识（ADR-0013 的 L3 层）：把线上运行的版本追溯到具体提交。
 * 来自 Cloudflare 官方 version metadata binding；本地开发/未配置时缺失，
 * 因此全部 optional —— 旧客户端解析不受影响。
 */
export const buildInfoSchema = z.object({
  /** 部署时打的版本标签，CI 取 commit sha 前 12 位 */
  commit: z.string().min(1).max(64).optional(),
  /** 版本创建时间（ISO 8601） */
  builtAt: z.string().min(1).max(64).optional(),
  /** Cloudflare Worker Version ID */
  versionId: z.string().min(1).max(64).optional(),
});
export type BuildInfo = z.infer<typeof buildInfoSchema>;

/** GET /api/v1/health */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.literal(SERVICE_NAME),
  version: z.string().min(1),
  env: z.string().min(1),
  time: z.number().int().nonnegative(),
  ...buildInfoSchema.shape,
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** GET /api/v1/version */
export const versionResponseSchema = z.object({
  name: z.literal(SERVICE_NAME),
  version: z.string().min(1),
  apiVersion: z.literal(API_VERSION),
  ...buildInfoSchema.shape,
});
export type VersionResponse = z.infer<typeof versionResponseSchema>;

// ---------------------------------------------------------------------------
// 认证
// ---------------------------------------------------------------------------

export const authUserSchema = z.object({ name: z.string().min(1) });
export type AuthUser = z.infer<typeof authUserSchema>;

/** POST /api/v1/auth/login */
export const loginRequestSchema = z.object({
  password: z.string().min(1).max(256),
  totp: z.string().min(6).max(8).optional(),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const loginResponseSchema = z.object({
  ok: z.literal(true),
  user: authUserSchema,
  expiresAt: z.number().int().positive(),
});
export type LoginResponse = z.infer<typeof loginResponseSchema>;

/**
 * TOTP 二次验证（§3.4）。GET /api/v1/auth/totp/setup 是唯一会下发 secret 的响应：
 * 一次性生成且仅在未启用时可用；之后任何响应/日志/审计都不再回显该值。
 */
export const totpSetupResponseSchema = z.object({
  secret: z.string().min(1),
  otpauthUri: z.string().min(1),
});
export type TotpSetupResponse = z.infer<typeof totpSetupResponseSchema>;

/** POST /api/v1/auth/totp/enable | /auth/totp/disable：只提交 6 位验证码 */
export const totpCodeRequestSchema = z.object({
  code: z.string().regex(/^\d{6}$/, '验证码必须是 6 位数字'),
});
export type TotpCodeRequest = z.infer<typeof totpCodeRequestSchema>;

/** GET /api/v1/auth/me */
export const meResponseSchema = z.object({
  user: authUserSchema,
  totpEnabled: z.boolean().optional(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

// ---------------------------------------------------------------------------
// 节点（v3：endpoint 是 Agent 的 HTTPS 地址，可为直连或隧道）
// ---------------------------------------------------------------------------

export const preferredRouteSchema = z.enum(['direct', 'tunnel']);
export type PreferredRoute = z.infer<typeof preferredRouteSchema>;

/**
 * 节点接入方式（唯一入口语义）：
 * - domain：域名 + ACME 公网证书，Agent 监听 443/自定义 HTTPS 端口；
 * - tunnel：Cloudflare Tunnel，Agent 只监听回环，面板安装 cloudflared；
 * - ip：裸 IP 直连（仅 http，需显式 allowInsecure）。
 */
export const nodeAccessModeSchema = z.enum(['domain', 'tunnel', 'ip']);
export type NodeAccessMode = z.infer<typeof nodeAccessModeSchema>;

export const nodeStatusSchema = z.enum(['unknown', 'online', 'offline']);
export type NodeStatus = z.infer<typeof nodeStatusSchema>;

/**
 * 节点应用摘要（2026-11-10）：全部由 D1 期望配置派生，零节点连接。
 * 未配置的项为 null，UI 不渲染（显示即开启）；只有 GET /nodes 与 GET /nodes/:id 携带。
 */
export const nodeAppSummarySchema = z.object({
  /** 期望模式：wg=组网节点，caddy=Caddy 网关，null=未配置 WireGuard */
  mode: z.enum(['wg', 'caddy']).nullable(),
  /** WireGuard 开启时的 Peer 总数（含停用）；未开启/未配置为 null */
  peers: z.number().int().nonnegative().nullable(),
  /** 已发布站点计数（total 含停用）；无站点为 null */
  sites: z
    .object({
      total: z.number().int().nonnegative(),
      disabled: z.number().int().nonnegative(),
    })
    .nullable(),
  /** 端口转发规则数；无规则为 null */
  forwards: z.number().int().nonnegative().nullable(),
});
export type NodeAppSummary = z.infer<typeof nodeAppSummarySchema>;

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidCalendarDate(value: string): boolean {
  const m = CALENDAR_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** 固定公历日期（YYYY-MM-DD，严格校验真实存在日期，REJECT 2026-02-30 等无效日期） */
export const calendarDateSchema = z
  .string()
  .trim()
  .regex(CALENDAR_DATE_RE, '日期格式应为 YYYY-MM-DD')
  .refine(isValidCalendarDate, '无效的公历日期');

export const nodeLocationSchema = z.string().trim().min(1).max(64);
export const nodeProviderSchema = z.string().trim().min(1).max(64);
export const nodeOpenPortProtoSchema = z.enum(['tcp', 'udp', 'both']);
export type NodeOpenPortProto = z.infer<typeof nodeOpenPortProtoSchema>;

const OPEN_PORT_SPEC_RE = /^\d{1,5}(?:-\d{1,5})?$/;
export const nodeOpenPortSpecSchema = z
  .string()
  .trim()
  .regex(OPEN_PORT_SPEC_RE, '端口格式应为单端口或区间（如 443 或 20000-20010）')
  .refine((val) => {
    const [startRaw, endRaw] = val.split('-');
    const start = Number(startRaw);
    const end = endRaw === undefined ? start : Number(endRaw);
    return (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 1 &&
      start <= 65535 &&
      end >= start &&
      end <= 65535
    );
  }, '端口范围须在 1-65535 之间且起始不大于结束');

export const nodeOpenPortItemSchema = z.object({
  port: nodeOpenPortSpecSchema,
  proto: nodeOpenPortProtoSchema.default('both'),
  note: z.string().trim().max(64).default(''),
});
export type NodeOpenPortItem = z.infer<typeof nodeOpenPortItemSchema>;
export const nodeOpenPortsSchema = z.array(nodeOpenPortItemSchema).max(256);

export const nodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  endpoint: z.string().min(1),
  tunnelEndpoint: z.string().nullable(),
  /** 历史兼容保留字段（浏览器直连已下线，统一返回 null） */
  liveEndpoint: z.string().nullable(),
  /** 面板代建 DNS 时选定的域名（如 hub.example.com）；未绑定为 null */
  domain: z.string().nullable().optional(),
  /** 接入方式；服务端总会返回，默认值仅用于兼容旧客户端/旧 fixture */
  accessMode: nodeAccessModeSchema.default('domain'),
  /** 引用的全局隧道 id（accessMode=tunnel 时有值） */
  tunnelId: z.string().nullable().default(null),
  /** 是否允许明文 http 入口（IP 直连模式必须为 true） */
  allowInsecure: z.boolean().default(false),
  preferredRoute: preferredRouteSchema,
  status: nodeStatusSchema,
  /** 节点固定到期日期（YYYY-MM-DD，手动维护、不自动顺延；未设置为 null） */
  expiresAt: calendarDateSchema.nullable().optional(),
  /** 节点主机位置（可选，支持 IP 自动识别与手动覆盖；最长 64 字符） */
  location: z.string().max(64).nullable().optional(),
  /** 节点云厂商/提供商（可选，如 阿里云 / AWS / GCP；最长 64 字符） */
  provider: z.string().max(64).nullable().optional(),
  /** 节点已开放端口池声明（可选，供应用发布与端口转发快速选填） */
  openPorts: nodeOpenPortsSchema.optional(),
  /** 节点绑定的全局证书库 ID（accessMode=domain 时可选；首次安装直拉与续期自动同步） */
  tlsCertId: z.string().nullable().optional(),
  lastSeenAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** D1 派生应用摘要；仅列表与详情路由返回，创建/修改响应不带 */
  summary: nodeAppSummarySchema.optional(),
});
export type Node = z.infer<typeof nodeSchema>;

/** Agent 入口地址：允许域名或裸 IP（IP 由 Worker 走 TCP socket，域名走 fetch），不允许凭据/路径/查询串 */
const endpointUrlSchema = z
  .string()
  .trim()
  .url()
  .max(255)
  .regex(/^https?:\/\//i, '必须是 http(s) 地址')
  .regex(
    /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^/?#@:\s]+)(?::\d{1,5})?\/?$/i,
    '入口地址只允许协议、主机名与端口，不能包含凭据、路径或查询串',
  );

/** POST /api/v1/nodes：响应里一次性返回 token（之后不再回显） */
export const createNodeRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  /** tunnel 模式可省略：服务端用隧道域名推导为 https://<hostname> */
  endpoint: endpointUrlSchema.optional(),
  tunnelEndpoint: endpointUrlSchema.optional(),
  liveEndpoint: endpointUrlSchema.optional(),
  /** 选用已有 CF 解析记录时写入节点域名（不新建 DNS 记录） */
  domain: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/, '域名格式不正确')
    .optional(),
  /** 接入方式；不传时按 tunnelId / endpoint 协议推导 */
  accessMode: nodeAccessModeSchema.optional(),
  /** 引用全局隧道配置（accessMode=tunnel 时必填） */
  tunnelId: z.string().trim().min(1).max(64).nullish(),
  preferredRoute: preferredRouteSchema.optional(),
  /** 允许明文 http 入口（IP 直连模式）；生产环境仅此项为 true 时跳过 https 门禁 */
  allowInsecure: z.boolean().optional(),
  /** 节点固定到期日期（YYYY-MM-DD，可选；不自动顺延） */
  expiresAt: calendarDateSchema.nullable().optional(),
  /** 节点主机位置（可选；支持 IP 自动识别或手动填入） */
  location: nodeLocationSchema.nullable().optional(),
  /** 节点云厂商/提供商（可选） */
  provider: nodeProviderSchema.nullable().optional(),
  /** 节点已开放端口池声明（可选） */
  openPorts: nodeOpenPortsSchema.optional(),
  /** 绑定全局证书库记录（仅 accessMode=domain 时有效） */
  tlsCertId: z.string().trim().min(1).max(64).nullish(),
});
export type CreateNodeRequest = z.infer<typeof createNodeRequestSchema>;

/** PATCH /api/v1/nodes/:id */
export const updateNodeRequestSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  endpoint: endpointUrlSchema.optional(),
  tunnelEndpoint: endpointUrlSchema.nullish(),
  liveEndpoint: endpointUrlSchema.nullish(),
  /** 改接入方式时同步绑定域名；传 null 表示清除（如切回裸 IP / 自定义入口） */
  domain: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/, '域名格式不正确')
    .nullish(),
  preferredRoute: preferredRouteSchema.optional(),
  /** 接入方式；改为 tunnel 时必须同时给出 tunnelId，改为 ip 时必须 allowInsecure=true */
  accessMode: nodeAccessModeSchema.optional(),
  tunnelId: z.string().trim().min(1).max(64).nullish(),
  allowInsecure: z.boolean().optional(),
  /** 轮换节点 token（明文，仅在请求中出现；存储走加密 tokenEnc，审计只记 tokenRotated） */
  token: z.string().trim().min(16).max(128).optional(),
  /** 节点固定到期日期（YYYY-MM-DD，传 null 表示清除） */
  expiresAt: calendarDateSchema.nullable().optional(),
  /** 节点主机位置（传 null 表示清除） */
  location: nodeLocationSchema.nullable().optional(),
  /** 节点云厂商/提供商（传 null 表示清除） */
  provider: nodeProviderSchema.nullable().optional(),
  /** 节点已开放端口池声明（全量替换；传空数组表示清空） */
  openPorts: nodeOpenPortsSchema.optional(),
  /** 绑定/更换/解绑全局证书库记录（仅 accessMode=domain 时有效；传 null 表示解绑） */
  tlsCertId: z.string().trim().min(1).max(64).nullish(),
});
export type UpdateNodeRequest = z.infer<typeof updateNodeRequestSchema>;

export const nodeResponseSchema = z.object({ node: nodeSchema });
export type NodeResponse = z.infer<typeof nodeResponseSchema>;

export const nodeWithTokenResponseSchema = z.object({
  node: nodeSchema,
  token: z.string().min(1),
});
export type NodeWithTokenResponse = z.infer<typeof nodeWithTokenResponseSchema>;

export const nodeListResponseSchema = z.object({ nodes: z.array(nodeSchema) });
export type NodeListResponse = z.infer<typeof nodeListResponseSchema>;

// ---------------------------------------------------------------------------
// 全局隧道配置（PR1）：面板只存「域名 / 源站端口 / Token」，不做 CF Tunnel CRUD
// ---------------------------------------------------------------------------

/** 隧道对外域名（CNAME 指向 <id>.cfargotunnel.com，橙云）。 */
export const tunnelHostnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/, '域名格式不正确');

export const tunnelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  hostname: z.string().min(1),
  /** Agent 在本机监听的端口（cloudflared 回源 127.0.0.1:<originPort>） */
  originPort: z.number().int().min(1).max(65535),
  /** 是否已保存可解密的 Token（响应永不回显明文） */
  hasToken: z.boolean(),
  /** 由面板建或从 Cloudflare 导入（记有 Cloudflare 隧道 ID，可随删除清理）；手工填 Token 的为 false */
  managed: z.boolean().default(false),
  /** managed 时的 Cloudflare 隧道 ID */
  cfTunnelId: z.string().nullable().default(null),
  /** managed 时是否由面板代建了 CNAME（删除清理时一并删除） */
  hasDnsRecord: z.boolean().default(false),
  /** 建 / 导入该隧道的「设置 → 账号」条目 id（UI 按账号归类）；手工隧道为 null */
  credentialId: z.string().nullable().default(null),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Tunnel = z.infer<typeof tunnelSchema>;

export const tunnelListResponseSchema = z.object({ tunnels: z.array(tunnelSchema) });
export type TunnelListResponse = z.infer<typeof tunnelListResponseSchema>;

export const tunnelResponseSchema = z.object({ tunnel: tunnelSchema });
export type TunnelResponse = z.infer<typeof tunnelResponseSchema>;

export const createTunnelRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  hostname: tunnelHostnameSchema,
  originPort: z.number().int().min(1).max(65535).default(8880),
  /** cloudflared token；只写不读 */
  token: z.string().trim().min(20).max(4096),
});
export type CreateTunnelRequest = z.infer<typeof createTunnelRequestSchema>;

export const updateTunnelRequestSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  hostname: tunnelHostnameSchema.optional(),
  originPort: z.number().int().min(1).max(65535).optional(),
  /** 不传 = 保留已存 Token */
  token: z.string().trim().min(20).max(4096).optional(),
});
export type UpdateTunnelRequest = z.infer<typeof updateTunnelRequestSchema>;

/** 单级子域名标签（不含点；`@` 不支持，隧道必须用子域名）。 */
export const tunnelSubdomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, '子域名只能包含小写字母、数字和连字符');

/**
 * POST /tunnels/provision（ADR-0026）：用「设置 → 账号」凭据在 Zone 所属账号下
 * 建远程托管隧道、写回源规则、建代理 CNAME、取 Token 并落库。
 */
export const provisionTunnelRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  credentialId: z.string().trim().min(1).max(64),
  zoneId: z.string().trim().min(1).max(64),
  subdomain: tunnelSubdomainSchema,
  originPort: z.number().int().min(1).max(65535).default(8880),
});
export type ProvisionTunnelRequest = z.infer<typeof provisionTunnelRequestSchema>;

/** GET /tunnels/remote?credentialId=：凭据可见账号内的隧道（只读，不含 Token）。 */
export const remoteTunnelSchema = z.object({
  cfTunnelId: z.string().min(1),
  cfAccountId: z.string().min(1),
  name: z.string(),
  /** Cloudflare 侧状态：inactive / healthy / degraded / down */
  status: z.string(),
  /** 回源到 127.0.0.1 / localhost 的公网域名（远程托管隧道才有） */
  hostname: z.string().nullable(),
  originPort: z.number().int().nullable(),
  /** 远程托管且恰好一条回环 ingress 时才可导入 */
  importable: z.boolean(),
  /** 不可导入的原因（中文） */
  reason: z.string().nullable(),
  /** 已在面板隧道列表中 */
  imported: z.boolean(),
});
export type RemoteTunnel = z.infer<typeof remoteTunnelSchema>;

export const remoteTunnelListResponseSchema = z.object({ tunnels: z.array(remoteTunnelSchema) });
export type RemoteTunnelListResponse = z.infer<typeof remoteTunnelListResponseSchema>;

/** POST /tunnels/import：导入已有远程托管隧道（Worker 现场取 Token，不经浏览器）。 */
export const importTunnelRequestSchema = z.object({
  credentialId: z.string().trim().min(1).max(64),
  cfAccountId: z.string().trim().min(1).max(64),
  cfTunnelId: z.string().trim().min(1).max(64),
  /** 不传沿用 Cloudflare 侧名称 */
  name: z.string().trim().min(1).max(64).optional(),
});
export type ImportTunnelRequest = z.infer<typeof importTunnelRequestSchema>;

/** DELETE /tunnels/:id?cleanup=1 的结果：cleanup 时说明 Cloudflare 侧清理情况。 */
export const deleteTunnelResponseSchema = z.object({
  ok: z.literal(true),
  /** 本次是否尝试了 Cloudflare 侧清理 */
  cleaned: z.boolean(),
});
export type DeleteTunnelResponse = z.infer<typeof deleteTunnelResponseSchema>;

/**
 * POST /api/v1/nodes/probe：一次请求探测全部节点（首页打开时只发一次）。
 * 单个节点失败只影响自己这一项（reachable:false），整体始终 200。
 */
export const nodeProbeAppSchema = z.object({
  name: z.string().min(1),
  /** 适配器自报是否已安装；未上报为 null（不伪造） */
  installed: z.boolean().nullable(),
  /** 适配器自报是否运行中；未上报为 null */
  running: z.boolean().nullable(),
});
export type NodeProbeApp = z.infer<typeof nodeProbeAppSchema>;

export const nodeAppVerdictSchema = z.enum(['online', 'issue', 'unknown']);
export type NodeAppVerdict = z.infer<typeof nodeAppVerdictSchema>;

export const nodeAppIssueSchema = z.object({
  name: z.string().min(1),
  domain: z.string(),
  state: z.enum(['down', 'warn']),
  status: z.number().int().nullable(),
});
export type NodeAppIssue = z.infer<typeof nodeAppIssueSchema>;

export const nodeAppsProjectionSchema = z.object({
  online: z.number().int().nonnegative().nullable(),
  total: z.number().int().nonnegative(),
  issues: z.array(nodeAppIssueSchema),
  staticCount: z.number().int().nonnegative(),
  redirectCount: z.number().int().nonnegative(),
});
export type NodeAppsProjection = z.infer<typeof nodeAppsProjectionSchema>;

export const nodePeersProjectionSchema = z.object({
  online: z.number().int().nonnegative().nullable(),
  total: z.number().int().nonnegative(),
  enabled: z.boolean(),
  offline: z.array(z.string().min(1)),
  interfaceName: z.string().nullable(),
  listenPort: z.number().int().positive().nullable(),
});
export type NodePeersProjection = z.infer<typeof nodePeersProjectionSchema>;

export const nodeForwardsProjectionSchema = z.object({
  total: z.number().int().nonnegative(),
  tcpCount: z.number().int().nonnegative(),
  udpCount: z.number().int().nonnegative(),
});
export type NodeForwardsProjection = z.infer<typeof nodeForwardsProjectionSchema>;

export const expiringCertSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  daysLeft: z.number().int(),
  nodeId: z.string().nullable(),
  renewable: z.boolean().optional(),
  autoSync: z.boolean().optional(),
});
export type ExpiringCertSummary = z.infer<typeof expiringCertSummarySchema>;

export const nodeCertsProjectionSchema = z.object({
  count: z.number().int().nonnegative(),
  soonestDaysLeft: z.number().int().nullable(),
  expiring: z.array(expiringCertSummarySchema),
});
export type NodeCertsProjection = z.infer<typeof nodeCertsProjectionSchema>;

export const nodeAccessCertSchema = z.object({
  daysLeft: z.number().int().nullable(),
  tlsState: z.enum(['verified', 'failed', 'none', 'unknown']),
});
export type NodeAccessCert = z.infer<typeof nodeAccessCertSchema>;

export const nodeProbeProjectionSchema = z.object({
  apps: nodeAppsProjectionSchema,
  peers: nodePeersProjectionSchema,
  forwards: nodeForwardsProjectionSchema,
  certs: nodeCertsProjectionSchema,
  accessCert: nodeAccessCertSchema,
  expiresAt: calendarDateSchema.nullable().optional(),
  expiresDaysLeft: z.number().int().nullable().optional(),
});
export type NodeProbeProjection = z.infer<typeof nodeProbeProjectionSchema>;

export const nodeProbeItemSchema = z.object({
  id: z.string().min(1),
  reachable: z.boolean(),
  route: preferredRouteSchema.nullable(),
  via: z.enum(['fetch', 'tcp']).nullable(),
  error: z.string().nullable(),
  lastSeenAt: z.number().int().nonnegative().nullable(),
  /**
   * 适配器实装/运行状态（来自 /state，只含名称与布尔值，不含任何 secrets）。
   * 节点不可达或 /state 解析失败时缺失；前端据 D1 摘要与它的差集表达
   * 「实装未纳管」与「D1 有、实装无」。
   */
  apps: z.array(nodeProbeAppSchema).optional(),
  /** 节点上报的 Agent 版本号（从既有 /state 响应透传，无额外请求）；不可达时省略或为 null。 */
  agentVersion: z.string().nullable().optional(),
  /** 首页与 VM 概况同源的投影（应用/Peer/转发/证书与接入证书结论）。 */
  projection: nodeProbeProjectionSchema.optional(),
});
export type NodeProbeItem = z.infer<typeof nodeProbeItemSchema>;

export const nodeProbeResponseSchema = z.object({
  probedAt: z.number().int().nonnegative(),
  nodes: z.array(nodeProbeItemSchema),
  /** 全库临期/已过期证书（≤14 天），供首页统一待办使用。 */
  expiringCerts: z.array(expiringCertSummarySchema).optional(),
});
export type NodeProbeResponse = z.infer<typeof nodeProbeResponseSchema>;

export const singleNodeProbeResponseSchema = z.object({
  probedAt: z.number().int().nonnegative(),
  node: nodeProbeItemSchema,
});
export type SingleNodeProbeResponse = z.infer<typeof singleNodeProbeResponseSchema>;

export const expiringCertsResponseSchema = z.object({
  checkedAt: z.number().int().nonnegative(),
  expiringCerts: z.array(expiringCertSummarySchema),
});
export type ExpiringCertsResponse = z.infer<typeof expiringCertsResponseSchema>;

// ---------------------------------------------------------------------------
// 应用配置 / Agent 契约（Worker 对 config 只存储不解析）
// ---------------------------------------------------------------------------

/** 最近一次 apply 失败摘要（D6：app_configs.last_apply_error） */
export const appApplyErrorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(500),
  at: z.number().int().nonnegative().optional(),
});
export type AppApplyError = z.infer<typeof appApplyErrorSchema>;

export const appConfigSchema = z.object({
  app: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  config: z.record(z.string(), z.unknown()),
  rev: z.number().int().nonnegative(),
  appliedRev: z.number().int().nonnegative().nullable(),
  /** 最近一次 apply 失败的错误摘要；成功 apply / 重新保存配置后为 null */
  lastApplyError: appApplyErrorSchema.nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type AppConfig = z.infer<typeof appConfigSchema>;

/** PUT /api/v1/nodes/:id/apps/:app */
export const putAppConfigRequestSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  schemaVersion: z.number().int().positive().default(1),
  note: z.string().max(255).optional(),
  baseRev: z.number().int().nonnegative().optional(),
});
export type PutAppConfigRequest = z.infer<typeof putAppConfigRequestSchema>;

export const appConfigResponseSchema = z.object({ app: appConfigSchema });
export type AppConfigResponse = z.infer<typeof appConfigResponseSchema>;

export const deleteAppConfigResponseSchema = z.object({
  ok: z.literal(true),
  deleted: z.boolean(),
});
export type DeleteAppConfigResponse = z.infer<typeof deleteAppConfigResponseSchema>;

export const appConfigListResponseSchema = z.object({
  apps: z.array(appConfigSchema),
  adapters: z.array(
    z
      .object({
        name: z.string().min(1),
        version: z.string().min(1),
        api: z.number().int().positive(),
      })
      .passthrough(),
  ),
  adaptersError: z.string().nullable(),
});
export type AppConfigListResponse = z.infer<typeof appConfigListResponseSchema>;

export const revisionSchema = z.object({
  app: z.string().min(1),
  rev: z.number().int().nonnegative(),
  config: z.record(z.string(), z.unknown()),
  note: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type Revision = z.infer<typeof revisionSchema>;

export const revisionListResponseSchema = z.object({
  revisions: z.array(revisionSchema),
});
export type RevisionListResponse = z.infer<typeof revisionListResponseSchema>;

/** POST /api/v1/nodes/:id/apps/:app/:action 的请求体 */
export const appActionRequestSchema = z.object({
  params: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/, '幂等键只允许字母、数字与 . _ : -')
    .optional(),
});
export type AppActionRequest = z.infer<typeof appActionRequestSchema>;

// ---------------------------------------------------------------------------
// Agent 返回的通用信封（Worker 原样透传，前端通用组件渲染）
// ---------------------------------------------------------------------------

export const agentErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AgentError = z.infer<typeof agentErrorSchema>;

export const resultCardSchema = z.object({
  title: z.string().min(1),
  value: z.string(),
  copy: z.boolean().optional(),
  qr: z.boolean().optional(),
  kind: z.enum(['url', 'secret', 'text', 'command']).optional(),
  primary: z.boolean().optional(),
});
export type ResultCard = z.infer<typeof resultCardSchema>;

export const fileChangeSchema = z.object({
  path: z.string().min(1),
  diff: z.string(),
});
export type FileChange = z.infer<typeof fileChangeSchema>;

export const agentEnvelopeSchema = z
  .object({
    ok: z.boolean(),
    rev: z.number().int().nonnegative().optional(),
    appliedRev: z.number().int().nonnegative().optional(),
    /** D-2/T2.2：Agent 当前持久化的 rev epoch（apply 响应回传；未采纳时缺省） */
    epoch: z.string().min(1).max(128).optional(),
    changes: z.array(fileChangeSchema).optional(),
    warnings: z.array(z.string()).optional(),
    result: z
      .object({ cards: z.array(resultCardSchema).optional() })
      .passthrough()
      .optional(),
    taskId: z.string().optional(),
    error: agentErrorSchema.nullable().optional(),
  })
  .passthrough();
export type AgentEnvelope = z.infer<typeof agentEnvelopeSchema>;

export const taskStateSchema = z.enum(['pending', 'running', 'done', 'error', 'canceled']);
export type TaskState = z.infer<typeof taskStateSchema>;

export const agentTaskSchema = z
  .object({
    id: z.string().min(1),
    state: taskStateSchema,
    progress: z.number().optional(),
    logs: z.array(z.string()).optional(),
    result: z.record(z.string(), z.unknown()).nullable().optional(),
    error: agentErrorSchema.nullable().optional(),
  })
  .passthrough();
export type AgentTask = z.infer<typeof agentTaskSchema>;

export const taskResponseSchema = z.object({ task: agentTaskSchema });
export type TaskResponse = z.infer<typeof taskResponseSchema>;

/**
 * B3：任务摘要（随 /state 与 10 秒快照下发，可选字段）。
 * 只含状态/进度/末几行脱敏日志，不含 result 与 error.details。
 */
export const agentTaskSummarySchema = z.object({
  id: z.string().min(1),
  app: z.string().min(1),
  action: z.string().min(1),
  state: taskStateSchema,
  progress: z.number().int().min(0).max(100),
  /** Unix 秒 */
  createdAt: z.number().int().nonnegative(),
  /** Unix 秒 */
  updatedAt: z.number().int().nonnegative(),
  /** 末几行日志；Agent 侧已脱敏与截断 */
  logs: z.array(z.string()),
  errorCode: z.string().min(1).optional(),
  errorMessage: z.string().min(1).optional(),
});
export type AgentTaskSummary = z.infer<typeof agentTaskSummarySchema>;

export const agentTasksSchema = z.object({
  items: z.array(agentTaskSummarySchema),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type AgentTasks = z.infer<typeof agentTasksSchema>;

export const adapterInfoSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    api: z.number().int().positive(),
    requiresRoot: z.boolean().optional(),
    requires_root: z.boolean().optional(),
    // Agent 返回动作元数据（对象）；兼容旧的字符串数组
    actions: z
      .union([z.array(z.string()), z.record(z.string(), z.unknown())])
      .optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    /** P1：Agent 能力声明（如 {pkgInstall:true, recipeInstall:true}）；旧 Agent 缺省。 */
    capabilities: z.record(z.string(), z.unknown()).optional(),
    description: z.string().optional(),
  })
  .passthrough();
export type AdapterInfo = z.infer<typeof adapterInfoSchema>;

export const adapterStateSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    appliedRev: z.number().int().nonnegative().nullable().optional(),
    status: z.record(z.string(), z.unknown()).optional(),
    /** Agent >= 0.24.2 在 /state 中顺带上报非空能力（如 pkgInstall），免去前端额外拉 /adapters */
    capabilities: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type AdapterState = z.infer<typeof adapterStateSchema>;

export const portEntrySchema = z.object({
  proto: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  app: z.string().min(1),
});
export type PortEntry = z.infer<typeof portEntrySchema>;

export const agentHostSchema = z
  .object({
    hostname: z.string().optional(),
    os: z.string().optional(),
    kernel: z.string().optional(),
    uptime: z.number().optional(),
    load: z.array(z.number()).optional(),
    disk: z.record(z.string(), z.unknown()).optional(),
    mem: z.record(z.string(), z.unknown()).optional(),
    publicIp: z.string().max(64).optional(),
    publicIpv6: z.string().max(64).optional(),
  })
  .passthrough();
export type AgentHost = z.infer<typeof agentHostSchema>;


export const agentOpsSchema = z
  .object({
    cpu: z
      .object({
        cores: z.number().int().nonnegative().optional(),
        model: z.string().nullable().optional(),
        usagePercent: z.number().nullable().optional(),
        load: z.array(z.number()).nullable().optional(),
      })
      .partial()
      .optional(),
    mem: z
      .object({
        total: z.number().optional(),
        used: z.number().optional(),
        available: z.number().optional(),
        percent: z.number().optional(),
      })
      .partial()
      .nullable()
      .optional(),
    swap: z.record(z.string(), z.unknown()).nullable().optional(),
    disks: z
      .array(
        z
          .object({
            name: z.string().optional(),
            path: z.string().optional(),
            total: z.number().optional(),
            used: z.number().optional(),
            free: z.number().optional(),
            percent: z.number().optional(),
            inodesPercent: z.number().nullable().optional(),
          })
          .partial(),
      )
      .optional(),
    network: z.record(z.string(), z.unknown()).nullable().optional(),
    services: z
      .object({
        services: z.array(z.object({ name: z.string(), state: z.string() })).optional(),
        failedUnits: z.array(z.string()).optional(),
      })
      .partial()
      .optional(),
    processes: z
      .array(
        z
          .object({
            pid: z.number().int().optional(),
            name: z.string().optional(),
            cpu: z.number().optional(),
            mem: z.number().optional(),
          })
          .partial(),
      )
      .optional(),
    rebootRequired: z.boolean().optional(),
    /**
     * 主机诊断新增的可选指标（旧 Agent 不上报，Worker 侧对应检查自动跳过）：
     * - oom：/proc/vmstat 的 oom_kill 累计值与最近一次增长时刻（Unix 秒）
     * - rootReadonly：根挂载是否被内核置为只读
     * - memoryPressure：/proc/pressure/memory 的 some avg60；缺 PSI 支持时不上报
     */
    oom: z
      .object({
        total: z.number().int().nonnegative(),
        lastIncreaseAt: z.number().int().nonnegative(),
      })
      .optional(),
    rootReadonly: z.boolean().optional(),
    memoryPressure: z.number().nullable().optional(),
    /**
     * 当前失败的 systemd 单元名（2026-11-16 U2）。
     *
     * 快照（`/snapshot`，10 秒轮询）与 `/state` 共用同一份采集。放在 `ops` 顶层
     * 而不是 `ops.services.failedUnits`，是因为快照过去不含 `services` 结构，
     * 保持平铺让前端两条路径读同一字段。
     *
     * **三态语义**（前端必须区分）：
     * - 数组（可为空）：采集成功，空数组 = 确实没有失败单元；
     * - 字段缺省：Agent 太旧（< 0.3.3）或这次没读到 —— 前端应退回读 `/state`；
     * - 不返回 `null`：不用 null 表达「不知道」，避免和「空数组」混淆。
     */
    failedUnits: z.array(z.string()).optional(),
    collectedAt: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  })
  .passthrough();
export type AgentOps = z.infer<typeof agentOpsSchema>;

/** D7：Agent 自身上报（向后兼容的可选字段） */
export const agentSelfSchema = z
  .object({
    version: z.string().min(1).max(64),
    /** Agent 当前 Unix 秒（用于诊断时钟偏差） */
    serverTime: z.number().int().nonnegative(),
    /** 从 wireguard 已生效配置 enabled 派生；未配置时不返回 */
    mode: z.enum(['wg', 'caddy']).optional(),
    /** D-2/T2.2：Agent 持久化的 rev epoch；旧 Agent（<0.1.13）不返回（Worker 按"待升级"处理） */
    epoch: z.string().min(1).max(128).optional(),
    /** Agent 自身 TLS 监听状态（仅 `--tls-cert` 启用时出现；方案 A 由 Caddy 终止 TLS 时不上报） */
    tls: z
      .object({
        enabled: z.boolean(),
        notAfter: z.number().int().nonnegative().optional(),
        names: z.array(z.string()).optional(),
        error: z.string().optional(),
      })
      .passthrough()
      .optional(),
    /** Agent 能力协商上报（v2 应用分发等，向后兼容） */
    capabilities: z
      .object({
        appManifest: z
          .object({
            schemas: z.array(z.number().int().positive()),
            features: z.array(z.string()),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type AgentSelf = z.infer<typeof agentSelfSchema>;

export const agentStateSchema = z
  .object({
    host: agentHostSchema,
    adapters: z.array(adapterStateSchema),
    ports: z.array(portEntrySchema),
    ops: agentOpsSchema.optional(),
    agent: agentSelfSchema.optional(),
    /** B3：任务摘要；旧 Agent 不返回（前端降级为「升级后可见」） */
    tasks: agentTasksSchema.optional(),
  })
  .passthrough();
export type AgentState = z.infer<typeof agentStateSchema>;

/**
 * 控制面实测的 TLS 结论（GET /nodes/:id/state 附带）。
 *
 * Workers 拿不到握手对端证书的字段（fetch 与 cloudflare:sockets 都不暴露 peer cert），
 * 但平台对 https 请求执行**完整且不可关闭**的校验（证书链 + 主机名 + 有效期），
 * 所以「https endpoint 的 /state 能通」本身就是「此刻存在一张对该域名有效的受信证书」
 * 的直接证据；带证书类报错的失败则是反证。这比读磁盘上的证书文件更接近事实——
 * 外部反代 / Caddy / Tunnel 终结 TLS 的节点根本没有 Agent 侧的证书文件可读。
 *
 * - `verified`：https endpoint 探测成功 = 证书对当前主机名有效且受信
 * - `failed`：探测失败且错误属于证书/TLS 类（过期、域名不匹配、不受信）
 * - `none`：endpoint 是 http，未启用 TLS（不是"未签发"）
 * - `unknown`：https endpoint 探测失败，但原因是网络/超时，无法判断证书
 */
export const tlsProbeSchema = z.object({
  state: z.enum(['verified', 'failed', 'none', 'unknown']),
  /** 实际被探测的接入地址（直连 endpoint 或隧道地址） */
  endpoint: z.string(),
  /** failed/unknown 时的失败原文，供展开详情查看 */
  detail: z.string().nullable(),
  checkedAt: z.number().int().nonnegative(),
});
export type TlsProbe = z.infer<typeof tlsProbeSchema>;

/** GET /api/v1/nodes/:id/state */
export const nodeStateResponseSchema = z.object({
  reachable: z.boolean(),
  route: preferredRouteSchema.nullable(),
  /** fetch = 域名/标准端口；tcp = 裸 IP / 非标端口（cloudflare:sockets） */
  via: z.enum(['fetch', 'tcp']).nullable(),
  state: agentStateSchema.nullable(),
  error: z.string().nullable(),
  /**
   * D-2/T2.2：Agent 回传的 epoch 与节点当前 rev_epoch 不一致 = "旧纪元"
   * （Agent 记着被删/被恢复前控制面的 rev 基线）。下一次 apply 会自动重置
   * Agent 基线并重新下发。旧 Agent 不回传 epoch 时不判定（视为待升级）。
   */
  epochStale: z.boolean().optional(),
  /** 控制面实测的 TLS 结论；旧 Worker 不返回（前端回退到适配器/证书库口径） */
  tls: tlsProbeSchema.nullable().optional(),
});
export type NodeStateResponse = z.infer<typeof nodeStateResponseSchema>;

export const overviewAppItemSchema = z.object({
  name: z.string().min(1),
  domain: z.string(),
  upstream: z.string(),
  verdict: nodeAppVerdictSchema,
  status: z.number().int().nullable(),
  error: z.string().nullable(),
});
export type OverviewAppItem = z.infer<typeof overviewAppItemSchema>;

export const overviewPeerItemSchema = z.object({
  name: z.string().min(1),
  online: z.boolean().nullable(),
  latestHandshake: z.number().int().nonnegative().nullable(),
});
export type OverviewPeerItem = z.infer<typeof overviewPeerItemSchema>;

export const overviewForwardItemSchema = z.object({
  name: z.string().min(1),
  listenPort: z.number().int().min(1).max(65535),
  targetHost: z.string(),
  targetPort: z.number().int().min(0).max(65535),
  protocol: z.enum(['tcp', 'udp']),
  active: z.boolean().nullable(),
});
export type OverviewForwardItem = z.infer<typeof overviewForwardItemSchema>;

export const overviewHostInfoSchema = z.object({
  hostname: z.string().nullable(),
  os: z.string().nullable(),
  kernel: z.string().nullable(),
  uptime: z.number().nonnegative().nullable(),
  agentVersion: z.string().nullable(),
});
export type OverviewHostInfo = z.infer<typeof overviewHostInfoSchema>;

export const overviewManagedServiceSchema = z.object({
  name: z.string().min(1),
  state: z.string().min(1),
});
export type OverviewManagedService = z.infer<typeof overviewManagedServiceSchema>;

export const overviewInstalledServiceStateSchema = z.enum([
  'running',
  'failed',
  'stopped',
  'unknown',
]);
export type OverviewInstalledServiceState = z.infer<typeof overviewInstalledServiceStateSchema>;

export const overviewInstalledServiceTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('systemd'),
    unit: z.string().min(1),
    user: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('manifest'),
    manifestId: z.string().min(1),
    instance: z.string().min(1),
  }),
  z.object({
    kind: z.literal('adapter'),
    app: z.string().min(1),
  }),
]);
export type OverviewInstalledServiceTarget = z.infer<typeof overviewInstalledServiceTargetSchema>;

export const overviewInstalledServiceSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  state: overviewInstalledServiceStateSchema,
  target: overviewInstalledServiceTargetSchema,
});
export type OverviewInstalledService = z.infer<typeof overviewInstalledServiceSchema>;

export const nodeGeoIpResponseSchema = z.object({
  ip: z.string().min(1),
  location: z.string().max(64).nullable(),
  provider: z.string().max(64).nullable().optional(),
});
export type NodeGeoIpResponse = z.infer<typeof nodeGeoIpResponseSchema>;

export const nodeOverviewDataSchema = z.object({
  apps: nodeAppsProjectionSchema.extend({ items: z.array(overviewAppItemSchema) }),
  peers: nodePeersProjectionSchema.extend({ items: z.array(overviewPeerItemSchema) }),
  forwards: nodeForwardsProjectionSchema.extend({ items: z.array(overviewForwardItemSchema) }),
  certs: nodeCertsProjectionSchema,
  accessCert: nodeAccessCertSchema,
  expiresAt: calendarDateSchema.nullable().optional(),
  expiresDaysLeft: z.number().int().nullable().optional(),
  publicIp: z.string().nullable().optional(),
  publicIpv6: z.string().nullable().optional(),
  host: overviewHostInfoSchema.nullable(),
  managedServices: z.array(overviewManagedServiceSchema),
  installedServices: z.array(overviewInstalledServiceSchema).optional(),
  failedUnits: z.array(z.string()).nullable(),
});
export type NodeOverviewData = z.infer<typeof nodeOverviewDataSchema>;

// ---------------------------------------------------------------------------
// C4：双模式预检（docs/dual-mode.md §6.1）
// ---------------------------------------------------------------------------

export const modeIssueSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  fixRoute: z.string().optional(),
  /** 阻断/影响的机器可读细节（例如冲突的 proto/port/occupiedBy）。 */
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ModeIssue = z.infer<typeof modeIssueSchema>;

/** 节点模式只剩 3 态：wg / caddy / unknown（Agent 不可达或未配置）。 */
export const nodeModeValueSchema = z.enum(['wg', 'caddy', 'unknown']);
export type NodeModeValue = z.infer<typeof nodeModeValueSchema>;

export const modeTargetSchema = z.enum(['wg', 'caddy']);
export type ModeTarget = z.infer<typeof modeTargetSchema>;

export const nodeModeSchema = z.object({
  nodeId: z.string().min(1),
  mode: nodeModeValueSchema,
  /** 下一个可切换到的模式；unknown 时为 null。 */
  target: modeTargetSchema.nullable(),
  reachable: z.boolean(),
  blockers: z.array(modeIssueSchema),
  warnings: z.array(modeIssueSchema),
  checkedAt: z.number().int().nonnegative(),
});
export type NodeMode = z.infer<typeof nodeModeSchema>;

/** GET /api/v1/nodes/:id/overview：聚合节点 D1 摘要、/state 与统一投影 */
export const nodeOverviewResponseSchema = z.object({
  node: nodeSchema,
  reachable: z.boolean(),
  route: preferredRouteSchema.nullable(),
  via: z.enum(['fetch', 'tcp']).nullable(),
  error: z.string().nullable(),
  epochStale: z.boolean().optional(),
  tls: tlsProbeSchema.nullable().optional(),
  state: agentStateSchema.nullable(),
  overview: nodeOverviewDataSchema,
  mode: nodeModeSchema.optional(),
  /** 节点 D1 已保存应用配置列表（/overview 本已查询，顺带回填免去前端再并发拉 /apps） */
  appConfigs: z.array(appConfigSchema).optional(),
});
export type NodeOverviewResponse = z.infer<typeof nodeOverviewResponseSchema>;

/**
 * 轻量快照（10s 轮询用）：只含主机指标与 CPU/内存/磁盘/负载，
 * 不含适配器状态/端口等需要子进程或网络探测的字段（那些走 `/state` 一次性探测）。
 */
export const agentSnapshotSchema = z
  .object({
    host: agentHostSchema.optional(),
    ops: agentOpsSchema.optional(),
    agent: agentSelfSchema.optional(),
    /** B3：任务摘要（进行中 + 最近终态，有上限）；旧 Agent 不返回 */
    tasks: agentTasksSchema.optional(),
    /** Agent 采集时刻（Unix 秒） */
    ts: z.number().int().nonnegative().optional(),
  })
  .passthrough();
export type AgentSnapshot = z.infer<typeof agentSnapshotSchema>;

/** GET /api/v1/nodes/:id/snapshot（无域名节点的控制面转发通道） */
export const nodeSnapshotResponseSchema = z.object({
  reachable: z.boolean(),
  route: preferredRouteSchema.nullable(),
  via: z.enum(['fetch', 'tcp']).nullable(),
  snapshot: agentSnapshotSchema.nullable(),
  error: z.string().nullable(),
  /** 命中 Worker 2 秒去重（多标签页合并）时为 true */
  cached: z.boolean().optional(),
});
export type NodeSnapshotResponse = z.infer<typeof nodeSnapshotResponseSchema>;

/** POST /api/v1/nodes/:id/apps/:app/rollback/:rev */
export const rollbackResponseSchema = z.object({
  ok: z.literal(true),
  app: appConfigSchema,
  appliedRev: z.number().int().nonnegative().nullable(),
});
export type RollbackResponse = z.infer<typeof rollbackResponseSchema>;


// ---------------------------------------------------------------------------
// C4：备份 / 恢复（节点全拓扑，不含私钥/证书 PEM）
// ---------------------------------------------------------------------------

export const backupAppSchema = z.object({
  app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  schemaVersion: z.number().int().positive().default(1),
  config: z.record(z.string(), z.unknown()),
});
export type BackupApp = z.infer<typeof backupAppSchema>;

export const backupManifestSchema = z.object({
  /** 导出时按字段名剥离的键（小写）；导入时不会接受这些键的新值。 */
  stripped: z.array(z.string()).default([]),
  /** 当前主密钥 id（来自 MASTER_ENC_KEY_ID，缺省 k1）；灾备恢复时先核对。 */
  encKeyId: z.string().min(1).default('k1'),
});
export type BackupManifest = z.infer<typeof backupManifestSchema>;

export const backupExportSchema = z.object({
  format: z.literal('khc-backup/v1'),
  version: z.literal(1),
  exportedAt: z.number().int().nonnegative(),
  manifest: backupManifestSchema.optional(),
  node: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    endpoint: z.string().min(1),
    tunnelEndpoint: z.string().nullable(),
    liveEndpoint: z.string().nullable(),
    preferredRoute: preferredRouteSchema,
  }),
  apps: z.array(backupAppSchema),
});
export type BackupExport = z.infer<typeof backupExportSchema>;

export const backupImportRequestSchema = backupExportSchema;
export type BackupImportRequest = z.infer<typeof backupImportRequestSchema>;

export const backupImportResponseSchema = z.object({
  ok: z.literal(true),
  nodeId: z.string().min(1),
  apps: z.array(
    z.object({
      app: z.string().min(1),
      rev: z.number().int().nonnegative(),
      schemaVersion: z.number().int().positive(),
    }),
  ),
});
export type BackupImportResponse = z.infer<typeof backupImportResponseSchema>;

// ---------------------------------------------------------------------------
// C3：证书库（全局）
// ---------------------------------------------------------------------------

export const certificateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  domains: z.array(z.string().min(1)),
  issuer: z.string().nullable(),
  notAfter: z.number().int().nonnegative().nullable(),
  sourceNodeId: z.string().nullable(),
  /** ACME 签发参数（只含非敏感元数据：provider / 设置键 / CA / 密钥类型） */
  acmeProvider: z.string().nullable().optional(),
  acmeCredentialKey: z.string().nullable().optional(),
  acmeCa: z.string().nullable().optional(),
  acmeKeyType: z.enum(['rsa', 'ec']).nullable().optional(),
  /** 能一键续期：来源节点 + provider + 凭据键齐全 */
  renewable: z.boolean().optional(),
  /** 续期/更新后自动同步到引用此证书的在线节点 */
  autoSync: z.boolean().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Certificate = z.infer<typeof certificateSchema>;

const certificateAcmeMetaSchema = z.object({
  provider: z.string().trim().min(1).max(64),
  credentialKey: z.string().trim().min(1).max(128),
  ca: z.string().trim().max(512).optional(),
  keyType: z.enum(['rsa', 'ec']).optional(),
});

export const createCertificateRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  domains: z.array(z.string().trim().min(1).max(255)).min(1),
  issuer: z.enum(['acme', 'selfsigned', 'manual']).default('manual'),
  notAfter: z.number().int().nonnegative().optional(),
  certPem: z.string().min(1).max(64 * 1024),
  keyPem: z.string().min(1).max(64 * 1024),
  sourceNodeId: z.string().trim().max(128).optional(),
  /** ACME 签发时记录参数，供后续一键续期 */
  acme: certificateAcmeMetaSchema.optional(),
});
export type CreateCertificateRequest = z.infer<typeof createCertificateRequestSchema>;

/** 控制面直连 Cloudflare DNS-01 签发 ACME 证书（无需节点安装 acme.sh）。 */
export const issueCfDnsCertificateRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  domains: z.array(z.string().trim().min(1).max(255)).min(1).max(100),
  accountId: z.string().trim().min(1).max(128),
  ca: z.enum(['letsencrypt', 'letsencrypt_staging']).default('letsencrypt'),
});
export type IssueCfDnsCertificateRequest = z.infer<typeof issueCfDnsCertificateRequestSchema>;

/** 续期成功后替换证书材料（元数据沿用，不需要重新提交） */
export const updateCertificateRequestSchema = z.object({
  certPem: z.string().min(1).max(64 * 1024),
  keyPem: z.string().min(1).max(64 * 1024),
  notAfter: z.number().int().nonnegative().optional(),
  domains: z.array(z.string().trim().min(1).max(255)).min(1).optional(),
  issuer: z.enum(['acme', 'selfsigned', 'manual']).optional(),
});
export type UpdateCertificateRequest = z.infer<typeof updateCertificateRequestSchema>;

/** 把证书安装到节点的 Agent TLS 目录并热重载 */
export const bindCertificateRequestSchema = z.object({
  nodeId: z.string().trim().min(1).max(128),
});
export type BindCertificateRequest = z.infer<typeof bindCertificateRequestSchema>;

export const certificateBindResponseSchema = z.object({
  ok: z.boolean(),
  nodeId: z.string().min(1),
  certPath: z.string().nullable(),
  keyPath: z.string().nullable(),
  notAfter: z.number().int().nonnegative().nullable(),
  reloaded: z.boolean(),
  restartRequired: z.boolean(),
  message: z.string().nullable(),
});
export type CertificateBindResponse = z.infer<typeof certificateBindResponseSchema>;


export const patchCertificateRequestSchema = z.object({
  autoSync: z.boolean(),
});
export type PatchCertificateRequest = z.infer<typeof patchCertificateRequestSchema>;

export const certificateUsageItemSchema = z.object({
  nodeId: z.string().min(1),
  nodeName: z.string(),
  apps: z.array(z.string()),
  isSourceNode: z.boolean(),
  isNodeTls: z.boolean().optional(),
});
export type CertificateUsageItem = z.infer<typeof certificateUsageItemSchema>;

export const certificateUsagesResponseSchema = z.object({
  usages: z.array(certificateUsageItemSchema),
});
export type CertificateUsagesResponse = z.infer<typeof certificateUsagesResponseSchema>;

export const certificateSyncRequestSchema = z.object({
  nodeId: z.string().min(1).optional(),
});
export type CertificateSyncRequest = z.infer<typeof certificateSyncRequestSchema>;

export const certificateSyncTargetResultSchema = z.object({
  nodeId: z.string().min(1),
  nodeName: z.string(),
  status: z.enum(['synced', 'offline', 'error']),
  appliedApps: z.array(z.string()),
  tlsBound: z.boolean(),
  error: z.string().nullable(),
});
export type CertificateSyncTargetResult = z.infer<typeof certificateSyncTargetResultSchema>;

export const certificateSyncResponseSchema = z.object({
  results: z.array(certificateSyncTargetResultSchema),
});
export type CertificateSyncResponse = z.infer<typeof certificateSyncResponseSchema>;

export const certificateResponseSchema = z.object({
  certificate: certificateSchema,
  syncResults: z.array(certificateSyncTargetResultSchema).optional(),
  /** 需按节点逐个调用 POST /certs/:id/sync 的目标节点清单（避免单请求子请求超限）。 */
  syncTargets: z.array(certificateUsageItemSchema).optional(),
});
export type CertificateResponse = z.infer<typeof certificateResponseSchema>;
export const certificateListResponseSchema = z.object({ certificates: z.array(certificateSchema) });
export type CertificateListResponse = z.infer<typeof certificateListResponseSchema>;
export const certificateMaterialResponseSchema = z.object({
  id: z.string().min(1),
  domains: z.array(z.string()),
  certPem: z.string(),
  keyPem: z.string(),
});
export type CertificateMaterialResponse = z.infer<typeof certificateMaterialResponseSchema>;

// ---------------------------------------------------------------------------
// P4 / ADR-0024：全局 SSH 密钥库（支持生成密钥对、导入公钥/私钥及加密托管私钥）
// ---------------------------------------------------------------------------

export const sshKeySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  publicKey: z.string().min(1),
  fingerprint: z.string().min(1),
  comment: z.string().nullable(),
  hasPrivateKey: z.boolean().default(false),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type SshKey = z.infer<typeof sshKeySchema>;

export const createSshKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    publicKey: z.string().trim().max(8 * 1024).optional(),
    privateKey: z.string().trim().max(32 * 1024).optional(),
  })
  .refine((val) => (val.publicKey ?? '').length > 0 || (val.privateKey ?? '').length > 0, {
    message: '请填写公钥或私钥',
  });
export type CreateSshKeyRequest = z.infer<typeof createSshKeyRequestSchema>;

export const generateSshKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
});
export type GenerateSshKeyRequest = z.infer<typeof generateSshKeyRequestSchema>;

export const updateSshKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
});
export type UpdateSshKeyRequest = z.infer<typeof updateSshKeyRequestSchema>;

export const sshKeyResponseSchema = z.object({ sshKey: sshKeySchema });
export type SshKeyResponse = z.infer<typeof sshKeyResponseSchema>;
export const generateSshKeyResponseSchema = z.object({
  sshKey: sshKeySchema,
  privateKey: z.string().min(1),
  filename: z.string().min(1),
});
export type GenerateSshKeyResponse = z.infer<typeof generateSshKeyResponseSchema>;
export const sshKeyMaterialResponseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  filename: z.string().min(1),
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
  fingerprint: z.string().min(1),
});
export type SshKeyMaterialResponse = z.infer<typeof sshKeyMaterialResponseSchema>;
export const sshKeyListResponseSchema = z.object({ sshKeys: z.array(sshKeySchema) });
export type SshKeyListResponse = z.infer<typeof sshKeyListResponseSchema>;

// ---------------------------------------------------------------------------
// C3：全局设置（只写不读，列表脱敏）
// ---------------------------------------------------------------------------

export const settingKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9._-]*$/i, '设置键只允许字母/数字/._-');

export const settingSchema = z.object({
  key: settingKeySchema,
  updatedAt: z.number().int().nonnegative(),
});
export type Setting = z.infer<typeof settingSchema>;

export const settingsListResponseSchema = z.object({ settings: z.array(settingSchema) });
export type SettingsListResponse = z.infer<typeof settingsListResponseSchema>;

export const putSettingRequestSchema = z.object({
  value: z.unknown(),
});
export type PutSettingRequest = z.infer<typeof putSettingRequestSchema>;

// ---------------------------------------------------------------------------
// C4：诊断（只读；错误码目录 + 运行时检查）
// 见 docs/diagnostics.md §4.1 / §4.2
// ---------------------------------------------------------------------------

/**
 * 核心诊断只覆盖连接与 Agent；应用问题由适配器通过 `problems` 上报，
 * 核心只做通用渲染与排序。见 docs/diagnostics.md §3。
 */
export const diagnosticLayerSchema = z.enum(['transport', 'agent', 'config']);
export type DiagnosticLayer = z.infer<typeof diagnosticLayerSchema>;

export const diagnosticFixModeSchema = z.enum(['action', 'config', 'manual']);
export type DiagnosticFixMode = z.infer<typeof diagnosticFixModeSchema>;

export const diagnosticHintCheckSchema = z.object({
  text: z.string().min(1).max(200),
  kind: z.enum(['auto', 'manual']),
  /** 只读命令：仅展示/复制，Worker 永远不执行 */
  command: z.string().max(300).optional(),
});
export type DiagnosticHintCheck = z.infer<typeof diagnosticHintCheckSchema>;

export const diagnosticHintFixSchema = z.object({
  mode: diagnosticFixModeSchema,
  label: z.string().min(1).max(24),
  actionId: z.string().max(64).optional(),
  level: z.enum(['L1', 'L2', 'L3']).optional(),
  route: z.string().max(200).optional(),
});
export type DiagnosticHintFix = z.infer<typeof diagnosticHintFixSchema>;

export const diagnosticHintSchema = z.object({
  code: z.string().regex(/^khc\.[a-z]+\.[a-z0-9_]+$/),
  layer: diagnosticLayerSchema,
  severity: z.enum(['info', 'warn', 'error']),
  title: z.string().min(1).max(40),
  summary: z.string().min(1).max(80),
  impact: z.string().min(1).max(80),
  aliases: z.array(z.string().max(64)).max(8),
  causes: z.array(z.string().max(160)).min(1).max(6),
  checks: z.array(diagnosticHintCheckSchema).min(1).max(8),
  fixes: z.array(diagnosticHintFixSchema).max(6),
  readOnly: z.boolean(),
  doc: z.string().max(120),
});
export type DiagnosticHint = z.infer<typeof diagnosticHintSchema>;

export const diagnosticHintsResponseSchema = z.object({
  hintsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/),
  hints: z.array(diagnosticHintSchema),
});
export type DiagnosticHintsResponse = z.infer<typeof diagnosticHintsResponseSchema>;

/** 诊断只展示问题，不再有 ok / unknown 行。 */
export const diagnosticSeveritySchema = z.enum(['info', 'warn', 'error']);
export type DiagnosticSeverity = z.infer<typeof diagnosticSeveritySchema>;

export const diagnosticEvidenceValueSchema = z.union([
  z.string().max(200),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type DiagnosticEvidenceValue = z.infer<typeof diagnosticEvidenceValueSchema>;

/** 诊断里“下一步可以做什么”的动作引用（由前端动作注册表执行）。 */
export const diagnosticActionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(24).optional(),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
});
export type DiagnosticAction = z.infer<typeof diagnosticActionSchema>;

/**
 * 适配器 status().problems 的条目（Agent 原样上报）。
 * `code` 是应用内的稳定 slug（如 `interface_down`），核心渲染时补上应用命名空间。
 */
export const adapterProblemSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_]*$/).max(48),
  severity: diagnosticSeveritySchema,
  title: z.string().min(1).max(40),
  hint: z.string().max(1000).optional(),
  action: diagnosticActionSchema.optional(),
  evidence: z.record(z.string().max(64), diagnosticEvidenceValueSchema).optional(),
});
export type AdapterProblem = z.infer<typeof adapterProblemSchema>;

export const diagnosticCheckSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  code: z.string().regex(/^khc\.[a-z][a-z0-9-]*\.[a-z0-9_]+$/),
  severity: diagnosticSeveritySchema,
  title: z.string().min(1).max(40),
  detail: z.string().max(300),
  /** 应用问题的归属应用（适配器 name）；核心码不带该字段。 */
  app: z.string().max(64).optional(),
  evidence: z.record(z.string().max(64), diagnosticEvidenceValueSchema).optional(),
  actions: z.array(diagnosticActionSchema).max(3).optional(),
});
export type DiagnosticCheck = z.infer<typeof diagnosticCheckSchema>;

export const nodeDiagnosticsResponseSchema = z.object({
  nodeId: z.string().min(1),
  generatedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  hintsVersion: z.string(),
  reachable: z.boolean(),
  route: preferredRouteSchema.nullable(),
  via: z.enum(['fetch', 'tcp']).nullable(),
  checks: z.array(diagnosticCheckSchema),
  truncated: z.boolean().optional(),
});
export type NodeDiagnosticsResponse = z.infer<typeof nodeDiagnosticsResponseSchema>;

// （C4：双模式契约已在 nodeOverviewResponseSchema 上方定义）

// ---------------------------------------------------------------------------
// C5：Agent 生命周期命令生成（docs/agent-lifecycle.md）
// Worker 只生成可复制的 shell 命令，不远程执行；命令内含一次性节点 token，
// 因此响应必须 no-store，且审计只记 type/mode，不记 command/token。
// ---------------------------------------------------------------------------

export const agentCommandModeSchema = z.enum(['system', 'user']);
export type AgentCommandMode = z.infer<typeof agentCommandModeSchema>;

/** 安装/升级/卸载（审计用）。 */
export const agentCommandTypeSchema = z.enum(['install', 'upgrade', 'uninstall']);
export type AgentCommandType = z.infer<typeof agentCommandTypeSchema>;

/** 包下载地址：必须 https、无空白/控制字符、≤2048，且禁止引号/反引号（防 shell 注入）。 */
export const agentPackageUrlSchema = z
  .string()
  .min(1, 'packageUrl 不能为空')
  .max(2048, 'packageUrl 不能超过 2048 字符')
  // 注意：zod 的 .url() 会规范化输入（例如吞掉换行），因此空白/控制字符
  // 必须在 .url() 之前按原始字符串拒绝，否则 "https://a/a\n.tgz" 会被悄悄修正。
  .refine((value) => !/[\s\u0000-\u001f\u007f]/.test(value), 'packageUrl 不允许空白或控制字符')
  .refine((value) => !/['`]/.test(value), 'packageUrl 不允许引号或反引号')
  .url('packageUrl 必须是合法 URL')
  .regex(/^https:\/\//i, 'packageUrl 必须是 https 地址');

/** 包校验和：64 位 hex，统一转小写。 */
export const agentSha256Schema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, 'sha256 必须是 64 位 hex')
  .transform((value) => value.toLowerCase());

/** POST /api/v1/nodes/:id/agent/{install,upgrade}-command */
/** 安装命令的可选组件（P0-1）：与 install.sh 的 --with-caddy/--with-wireguard/--with-socat/--tls/--tls-cn 对齐。 */
export const agentInstallOptionsSchema = z.object({
  withCaddy: z.boolean().optional(),
  withWireguard: z.boolean().optional(),
  withSocat: z.boolean().optional(),
  tls: z.boolean().optional(),
  /** 自签证书 CN：域名形态，禁止空白/引号/控制字符（会拼进 shell 命令） */
  tlsCn: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9.*-]+$/, '证书 CN 只允许域名形态字符（字母/数字/./-/*）')
    .optional(),
});
export type AgentInstallOptions = z.output<typeof agentInstallOptionsSchema>;

export const agentCommandRequestSchema = z
  .object({
    mode: agentCommandModeSchema,
    packageUrl: agentPackageUrlSchema.optional(),
    sha256: agentSha256Schema.optional(),
    /** 仅安装命令使用：附加 --with-caddy/--with-wireguard/--with-socat/--tls/--tls-cn */
    installOptions: agentInstallOptionsSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.packageUrl && !val.sha256) {
      ctx.addIssue({ code: 'custom', path: ['sha256'], message: '提供 packageUrl 时必须同时提供 sha256' });
    }
    if (val.sha256 && !val.packageUrl) {
      ctx.addIssue({ code: 'custom', path: ['packageUrl'], message: '提供 sha256 时必须同时提供 packageUrl' });
    }
  });
export type AgentCommandRequest = z.input<typeof agentCommandRequestSchema>;
export type AgentCommandPayload = z.output<typeof agentCommandRequestSchema>;

/**
 * POST /api/v1/nodes/:id/agent/uninstall-command。
 * 卸载只需要下载 uninstall.sh：调用方可不传包信息，由 Worker 用已签名的最新发布包注入。
 * 过渡期仍接受显式 packageUrl/sha256（旧客户端/手工高级路径）。
 */
export const agentUninstallCommandRequestSchema = z.object({
  mode: agentCommandModeSchema,
  packageUrl: agentPackageUrlSchema.optional(),
  sha256: agentSha256Schema.optional(),
  purge: z.boolean().default(false),
});
export type AgentUninstallCommandRequest = z.input<typeof agentUninstallCommandRequestSchema>;
export type AgentUninstallCommandPayload = z.output<typeof agentUninstallCommandRequestSchema>;
/** 命名别名（同一 schema，便于调用方按 uninstall 语义导入）。 */
export const agentCommandUninstallRequestSchema = agentUninstallCommandRequestSchema;

/** 响应：{command, script?, expiresAt?, mode, packageUrl, sha256}；token 不再返回给前端。 */
export const agentCommandResponseSchema = z.object({
  command: z.string().min(1).max(20_000),
  /** 完整可独立执行的 bash 脚本（供下载 .sh 或高级折叠区审查）。 */
  script: z.string().min(1).max(262_144).optional(),
  /** 一行引导命令过期时间戳（Unix 秒）。 */
  expiresAt: z.number().int().optional(),
  mode: agentCommandModeSchema,
  packageUrl: z.string().min(1).max(2048),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** 已废弃：安装脚本已直接内嵌 token，install-command 不再返回明文 token。 */
  token: z.string().min(1).max(512).optional(),
});
export type AgentCommandResponse = z.infer<typeof agentCommandResponseSchema>;

/** POST /api/v1/bootstrap：把完整运维/组网脚本存为短期一次性/有限次引导命令。 */
export const bootstrapCreateRequestSchema = z.object({
  script: z.string().min(1).max(262_144),
  kind: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{1,32}$/, '引导类型格式不合法')
    .default('script'),
  nodeId: z.string().min(1).max(64).optional(),
  sudo: z.boolean().default(true),
});
export type BootstrapCreateRequest = z.input<typeof bootstrapCreateRequestSchema>;
export type BootstrapCreatePayload = z.output<typeof bootstrapCreateRequestSchema>;

export const bootstrapCreateResponseSchema = z.object({
  url: z.string().url(),
  command: z.string().min(1).max(1024),
  expiresAt: z.number().int(),
});
export type BootstrapCreateResponse = z.infer<typeof bootstrapCreateResponseSchema>;

/** 节点安装引导拉取控制通道 TLS 证书响应（HMAC 鉴权，no-store） */
export const nodeBootstrapTlsResponseSchema = z.object({
  certPem: z.string().min(1),
  keyPem: z.string().min(1),
  domains: z.array(z.string()),
  notAfter: z.number().int().nullable(),
});
export type NodeBootstrapTlsResponse = z.infer<typeof nodeBootstrapTlsResponseSchema>;

// ---------------------------------------------------------------------------
// C5 阶段二：Agent 拉取式自升级/重装（docs/agent-lifecycle.md §7）
// Worker 只转发一次 POST；审计只记 url host 与 sha 前缀，不记完整 URL/token。
// ---------------------------------------------------------------------------

export const agentUpgradeRequestSchema = z.object({
  packageUrl: agentPackageUrlSchema,
  sha256: agentSha256Schema,
  /** 允许目标版本 == 当前版本（重装）；升级默认拒绝同版本。 */
  reinstall: z.boolean().default(false),
  /**
   * A-5：签名清单原文（AGENT_RELEASE_MANIFEST secret 的字符串）。服务端
   * （Worker）原样转发给 Agent；Agent 用包内内置公钥独立验签——由 Worker
   * 注入，不接受面板直传，调用方无需也不应传该字段。
   */
  manifest: z.string().min(1).max(64 * 1024).optional(),
});
export type AgentUpgradeRequest = z.input<typeof agentUpgradeRequestSchema>;
export type AgentUpgradePayload = z.output<typeof agentUpgradeRequestSchema>;

/** Agent 立即返回 202 accepted；真正结果在任务 /tasks/:id 与 /state.agent.version。 */
export const agentUpgradeResponseSchema = z
  .object({
    ok: z.literal(true),
    accepted: z.literal(true),
    taskId: z.string().min(1).optional(),
    fromVersion: z.string().min(1).optional(),
    targetVersion: z.string().min(1).optional(),
    mode: agentCommandModeSchema.optional(),
    message: z.string().optional(),
  })
  .passthrough();
export type AgentUpgradeResponse = z.infer<typeof agentUpgradeResponseSchema>;

// ---------------------------------------------------------------------------
// Cloudflare DNS 集成（#E1 / 第 5 步）：最小权限 Token（单 Zone 的
// Zone→DNS→Edit + Zone→Zone→Read），加密存储、只写不读。
// ---------------------------------------------------------------------------

/** Zone 名（如 example.com）；只允许普通域名，禁止 URL / 通配符。 */
export const cfZoneNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i, 'Zone 名必须是普通域名（如 example.com）');

/** 单条凭据（账号）里可用的 Zone；Token 只存密文，响应永不回显。 */
export const cfDnsZoneRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Zone 所属 Cloudflare 账号 ID（/zones 返回的 account.id）；旧数据刷新凭据后补齐（ADR-0026） */
  cfAccountId: z.string().optional(),
});
export type CfDnsZoneRef = z.infer<typeof cfDnsZoneRefSchema>;

export const cfDnsAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Cloudflare 账号名（/zones 返回的 account.name；拿不到为 null） */
  accountName: z.string().nullable(),
  /** 是否已保存可解密的 Token（响应永不回显明文） */
  hasToken: z.boolean(),
  enabled: z.boolean(),
  /** Token 是否带账户级 Cloudflare Tunnel 权限（保存/刷新凭据时探测，ADR-0026） */
  tunnelCapable: z.boolean().default(false),
  /** Token 能看到的全部 Zone */
  zones: z.array(cfDnsZoneRefSchema),
  /** 主人勾选启用的 Zone id（子集） */
  enabledZoneIds: z.array(z.string()),
});
export type CfDnsAccount = z.infer<typeof cfDnsAccountSchema>;

export const cfDnsAccountsResponseSchema = z.object({ accounts: z.array(cfDnsAccountSchema) });
export type CfDnsAccountsResponse = z.infer<typeof cfDnsAccountsResponseSchema>;

export const cfDnsAccountCreateRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  token: z.string().trim().min(20).max(200),
});
export type CfDnsAccountCreateRequest = z.infer<typeof cfDnsAccountCreateRequestSchema>;

export const cfDnsAccountUpdateRequestSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
  enabledZoneIds: z.array(z.string().min(1)).optional(),
});
export type CfDnsAccountUpdateRequest = z.infer<typeof cfDnsAccountUpdateRequestSchema>;

/** 添加节点时可选的 Zone（跨凭据汇总，只含已启用的）。 */
export const cfDnsZoneOptionSchema = cfDnsZoneRefSchema.extend({
  accountId: z.string(),
  accountName: z.string(),
  /** 所属凭据带隧道权限且已知 Cloudflare 账号 ID，可在该 Zone 一键建隧道（ADR-0026） */
  tunnelCapable: z.boolean().default(false),
});
export type CfDnsZoneOption = z.infer<typeof cfDnsZoneOptionSchema>;

export const cfDnsZoneListResponseSchema = z.object({ zones: z.array(cfDnsZoneOptionSchema) });
export type CfDnsZoneListResponse = z.infer<typeof cfDnsZoneListResponseSchema>;

/** 已启用 Zone 下的解析记录（只读；用于添加节点时选择已有记录）。 */
export const cfDnsZoneRecordSchema = z.object({
  id: z.string(),
  type: z.enum(['A', 'AAAA', 'CNAME']),
  name: z.string(),
  content: z.string(),
  proxied: z.boolean(),
  comment: z.string().nullable(),
  /** comment 命中面板标记 → 面板托管；仅用于展示，不据此决定写操作 */
  managed: z.boolean(),
});
export type CfDnsZoneRecord = z.infer<typeof cfDnsZoneRecordSchema>;

export const cfDnsZoneRecordsResponseSchema = z.object({
  zoneId: z.string(),
  zoneName: z.string(),
  records: z.array(cfDnsZoneRecordSchema),
});
export type CfDnsZoneRecordsResponse = z.infer<typeof cfDnsZoneRecordsResponseSchema>;

/**
 * POST /api/v1/cf-dns/resolve-check —— 从公网视角校验某个记录名当前解析成什么。
 * 走 DoH（Cloudflare 1.1.1.1），不需要任何 DNS 凭据，用于「改完记录到底生效没有」。
 */
export const cfDnsResolveCheckRequestSchema = z.object({
  name: z.string().trim().min(3).max(253),
  type: z.enum(['A', 'AAAA', 'CNAME']).optional(),
});
export type CfDnsResolveCheckRequest = z.infer<typeof cfDnsResolveCheckRequestSchema>;

export const cfDnsResolveCheckResponseSchema = z.object({
  name: z.string(),
  type: z.enum(['A', 'AAAA', 'CNAME']),
  /** NOERROR 且拿到同类型应答才算已生效 */
  resolved: z.boolean(),
  answers: z.array(z.string()),
  /** DoH 状态码：0 = NOERROR，3 = NXDOMAIN */
  status: z.number().int(),
  checkedAt: z.number().int().nonnegative(),
});
export type CfDnsResolveCheckResponse = z.infer<typeof cfDnsResolveCheckResponseSchema>;

export const cfDnsAccountResponseSchema = z.object({
  account: cfDnsAccountSchema,
  /** 本次拉取到的全部 Zone（添加/刷新时返回，便于勾选） */
  zones: z.array(cfDnsZoneRefSchema).optional(),
});
export type CfDnsAccountResponse = z.infer<typeof cfDnsAccountResponseSchema>;

/** 按所选 Zone + 子域名建记录（恰好单一启用 Zone 时也可省去 zoneId）。 */
export const cfDnsRecordCreateRequestSchema = z.object({
  nodeId: z.string().min(1).max(64),
  zoneId: z.string().min(1).max(64).optional(),
  subdomain: z
    .string()
    .trim()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i, '只能是一个子域名标签')
    .optional(),
});
export type CfDnsRecordCreateRequest = z.infer<typeof cfDnsRecordCreateRequestSchema>;

/** 代建结果；created=false 表示记录已存在（幂等重入）。 */
export const cfDnsRecordResponseSchema = z.object({
  created: z.boolean(),
  record: z.object({
    id: z.string(),
    type: z.enum(['A', 'AAAA']),
    name: z.string(),
    content: z.string(),
  }),
  /** 已写入节点的域名（= record.name） */
  domain: z.string().optional(),
});
export type CfDnsRecordResponse = z.infer<typeof cfDnsRecordResponseSchema>;

export const cfDnsRecordDeleteResponseSchema = z.object({
  deleted: z.boolean(),
  /** 删除失败不阻断节点删除，错误清单回显给面板告警。 */
  errors: z.array(z.string()),
});
export type CfDnsRecordDeleteResponse = z.infer<typeof cfDnsRecordDeleteResponseSchema>;

// ---------------------------------------------------------------------------
// 全局域名管理：单条解析记录增改删（设置页「域名」）
// ---------------------------------------------------------------------------

export const cfDnsRecordUpdateRequestSchema = z
  .object({
    type: z.enum(['A', 'AAAA', 'CNAME']).optional(),
    /** 完整记录名（如 node.example.com），必须是所选 Zone 的子域 */
    name: z.string().trim().min(1).max(253).optional(),
    content: z.string().trim().min(1).max(253).optional(),
    proxied: z.boolean().optional(),
    ttl: z.number().int().min(1).max(86400).optional(),
  })
  .refine(
    (value) =>
      value.type !== undefined ||
      value.name !== undefined ||
      value.content !== undefined ||
      value.proxied !== undefined ||
      value.ttl !== undefined,
    { message: '至少提供一个要修改的字段' },
  );
export type CfDnsRecordUpdateRequest = z.infer<typeof cfDnsRecordUpdateRequestSchema>;

export const cfDnsRecordItemResponseSchema = z.object({
  record: cfDnsZoneRecordSchema,
});
export type CfDnsRecordItemResponse = z.infer<typeof cfDnsRecordItemResponseSchema>;

/** 全局域名管理：在指定 Zone 下新建一条解析记录（不绑定节点）。 */
export const cfDnsRecordCreateForZoneRequestSchema = z.object({
  type: z.enum(['A', 'AAAA', 'CNAME']),
  /** 完整记录名（如 app.example.com），必须是所选 Zone 本身或其子域 */
  name: z.string().trim().min(1).max(253),
  content: z.string().trim().min(1).max(253),
  proxied: z.boolean().optional(),
  ttl: z.number().int().min(1).max(86400).optional(),
});
export type CfDnsRecordCreateForZoneRequest = z.infer<
  typeof cfDnsRecordCreateForZoneRequestSchema
>;

// ---------------------------------------------------------------------------
// R1：应用清单（只读仓库内置 schema=2 清单，随 Worker 构建并附 Ed25519 签名下发）
// ---------------------------------------------------------------------------

/**
 * 运行身份，安装时二选一：
 * - root：脚本以 root 执行；
 * - create：安装时按填写的用户名/密码建应用账号，脚本以该用户执行。
 * 旧值 shared 按 create 读入，绝不升级成 root。
 * manifest 里的 mode 只是安装表单的默认选项；manifest 不存密码。
 */
export const appRuntimeModeSchema = z.preprocess(
  (value) => (value === 'shared' ? 'create' : value),
  z.enum(['root', 'create']),
);
export type AppRuntimeMode = 'root' | 'create';

export const MANIFEST_V2_MIN_AGENT = '0.8.0';

export const appManifestSecretStatusSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  hint: z.string().optional(),
  configured: z.boolean(),
  allowHosts: z.array(z.string()),
  updatedAt: z.number().int().nonnegative().nullable(),
});
export type AppManifestSecretStatus = z.infer<typeof appManifestSecretStatusSchema>;

export const appManifestSecretsResponseSchema = z.object({
  secrets: z.array(appManifestSecretStatusSchema),
});
export type AppManifestSecretsResponse = z.infer<typeof appManifestSecretsResponseSchema>;

export const appManifestAnyDefinitionSchema = appManifestDefinitionV2Schema;
export type AppManifestAnyDefinition = z.infer<typeof appManifestDefinitionV2Schema>;

export const appManifestSchema = z.object({
  id: z.string().min(1),
  manifest: appManifestDefinitionV2Schema.optional(),
  invalid: z.boolean().optional(),
  error: z.string().optional(),
  enabled: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type AppManifest = z.infer<typeof appManifestSchema>;

export const appManifestListResponseSchema = z.object({
  appManifests: z.array(appManifestSchema),
});
export type AppManifestListResponse = z.infer<typeof appManifestListResponseSchema>;

/**
 * 安装动作的请求参数：只允许带 manifestId，由 Worker 从只读目录取出正文与签名后注入
 * params.manifest / params.manifestSignature。浏览器直接传 manifest 正文会被拒绝。
 */
export const manifestActionParamsSchema = z
  .object({
    manifestId: z.string().trim().min(1).max(48),
    values: z.record(z.string(), z.unknown()).default({}),
    instance: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[a-z][a-z0-9-]*$/, '实例名必须是小写 slug')
      .optional(),
    /** 安装时选的运行身份；不填用 manifest.runtime.mode。 */
    runtimeMode: appRuntimeModeSchema.optional(),
    /** 仅 create 时填写；用户名进审计，密码绝不落 D1、不进审计与日志。 */
    runtimeUser: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[a-z][a-z0-9_-]*$/, '用户名必须是小写字母开头')
      .optional(),
    runtimePassword: z.string().min(1).max(128).optional(),
    skipHooks: z.boolean().optional(),
  })
  .passthrough();
export type ManifestActionParams = z.infer<typeof manifestActionParamsSchema>;

export * from './manifest-v2';
