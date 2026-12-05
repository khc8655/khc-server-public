# 概览位置与到期提醒及节点概况卡片重构提案

> 状态：草案 ｜ 最后核验：2026-12-05 ｜ 关联：docs/design-v3.md、docs/ui-redesign/page-specs.md、docs/data-layering.md

## 1. 背景与现状缺口

1. **全局概览（`/`）缺少「到期时间」录入入口、提前 1 个月提醒与「主机位置」**：
   - D1 与后端契约已有 `nodes.expires_at`（`0014_node_expires_at.sql`，`YYYY-MM-DD`）及 `NodeExpiryChip`，但创建与编辑节点的 `AccessForm` 一直未暴露录入字段，面板无法填写；且当前 `EXPIRY_WARN_DAYS = 14`，未满足到期前 1 个月（30 天）提示需求。
   - 节点缺少「主机位置」字段，多云 / 多地区 VM 在首页卡片矩阵中难以快速辨识归属地。
2. **节点概况（`/hubs/:id`）右卡「主机」冗余受管服务、缺少公网 IP 与到期时间**：
   - 右卡底部「受管服务」（`khc-agent`、`caddy`）将与重构后的左卡职责重叠；同时缺少真实探测公网 IP（Tunnel、Cloudflare 橙云或 VPC 1:1 NAT 节点无法从接入域名读取真实出口 IP）与节点到期时间。
3. **节点概况左卡信息结构不统一、点击行未直达详情**：
   - 现左卡仅混排反代应用与网络（Peer + 转发），标题随内容在「应用 / 网络」间切换，未涵盖已安装服务（如 `khc-agent`、`caddy`、托管应用、扩展组件），且点击只跳往列表页、未打开对应对象详情抽屉。

## 2. 方案对比与推荐

### 2.1 公网 IP 探测（不落 D1）

- **方案 A（推荐）：Agent 探测本机真实出站公网 IP + IP 直连兜底**
  - `agent/khc/state.py` 的 `host` 新增可选 `publicIp`：进程内缓存 1 小时（`?force=1` 且距上次 >60s 可重探），请求内最多等待 0.8s，超时转后台单线程续探而不阻塞 `/state`；探得文本经 `ipaddress.ip_address` 校验并排除回环 / 私网 / 链路本地 / 保留段，单元测试通过注入探针运行、零真实联网。
  - `apps/api/src/lib/node-overview.ts` 优先采用 `state.host.publicIp`；旧 Agent 未上报时，仅 `accessMode === 'ip'`（或 `endpoint` 为裸公网 IP）回退该字面 IP，Tunnel 与域名模式不用 Cloudflare 边缘 IP 冒充，未探得返回 `null`、UI 显示「未探测」。严格遵守 `docs/data-layering.md` 运行态不写 D1 边界。
- **方案 B：Worker 侧对节点域名做 DoH 解析**
  - Tunnel 与 Cloudflare 橙云代理域名只会解析出 Cloudflare 边缘 Anycast IP，无法反映 VM 真实公网 IP，不推荐。

### 2.2 主机位置（IP 自动识别 + 手动填写 / 覆盖）

- **方案 A（推荐）：D1 扩展 `nodes.location` + 双通道自动识别与可覆盖手填**
  - 新增 `migrations/0017_node_location.sql`（`ALTER TABLE nodes ADD COLUMN location TEXT;`），契约 `location` 长度上限 64 字符（如 `日本 · 东京`、`美国 · 圣何塞`），创建 / 修改与节点列表统一回传。
  - **通道 1（添加 / 编辑节点表单 `AccessForm`）**：同批补齐选填「到期日期」（`YYYY-MM-DD` 日期控件，支持清空）与「主机位置」（文本输入 + 旁侧 `[按 IP 识别]` 按钮）；IP 直连输入有效公网 IP、或域名模式「检测解析」得到非代理公网 IP 且位置为空时自动填充。新增轻量鉴权辅助路由 `GET /api/v1/nodes/geoip?ip=<ip>`（Worker 调公共中文 GeoIP 接口如 `ipwho.is`，2.5s 超时，单测注入 `fetch` mock）。
  - **通道 2（存量与 Tunnel 节点首次自动回填）**：当 `GET /nodes/:id/overview` 或 `POST /nodes/probe` 获取到有效 `publicIp` 且数据库 `node.location === null` 时，Worker 在探活并发池结束后最多对 2 台未定位节点异步/收口查询 GeoIP 并一次性写入 `nodes.location`（失败记 10 分钟内存负缓存防重试风暴）；主人已填写的非空 `location` 永不自动覆盖。
- **方案 B：仅在创建 / 编辑表单手动填写 `location`**
  - 实现最简单，但存量机器与 Tunnel 节点全部需要逐台手工补录，体验偏繁琐。

### 2.3 到期时间展示与「提前 1 个月」告警口径

- 在 `apps/web/src/registry/thresholds.ts` 与 `apps/api/src/lib/node-overview.ts` 区分两类阈值：新增节点专属阈值 **`NODE_EXPIRY_WARN_DAYS = 30`**（`isNodeExpiringSoon` / `nodeExpiryTone`），全局 ACME 证书继续保持 `EXPIRY_WARN_DAYS = 14` 以维持 90 天证书正常自动续期节奏。
- **全局概览 `HubCard`**：节点名称右侧增加弱色位置标签（如 `日本 · 东京`，空值不渲染）；到期标签在 `> 30` 天显示中性灰 `到期 YYYY-MM-DD`，`1–30` 天变琥珀色 `到期剩 N 天` 并标亮卡片边框、进入页顶「需要处理」分诊条，`≤ 0` 天变红色 `今日到期` / `已过期 N 天`。
- **节点概况右卡「主机」**：移除底部「受管服务」区块（保留「N 个系统单元失败」灰色下钻入口），在系统/运行时长之后替换为两行键值：`IP 地址`（等宽 `publicIp` + 复制按钮，未探得显示 `未探测`）与 `到期时间`（`YYYY-MM-DD · 剩 N 天`、30 天内琥珀、≤0 天红，未设置显示 `未设置`）。同步移除节点概况页头（`PageHeader`）重复的 `NodeExpiryChip`，遵守 `ui-guidelines.md §2` 同处告警不重复渲染。

### 2.4 节点概况左卡「服务与应用」重构

- 左卡固定于两列栅格左侧、卡片标题固定为 **`服务与应用`**（不在卡头放置单一歧义跳转，分组内或行尾直接跳转）。卡内所有列表项统一使用 `.ui-overview-row`（`StatusDot + 名称 + 右侧状态文案 + ›`，窄屏 ≥56px 触控行高）：
  1. **应用**：展示已发布的 Caddy 反代应用（`overview.apps.items`），右侧状态统一展示 `正常` / `HTTP 5xx` 或 `不可达` / `未读取`；**点击跳转 `/hubs/:id/sites?drawer=site:<name>` 直接打开该应用编辑抽屉**；0 项时显示弱色空行「暂无已发布应用」。
  2. **服务**：由 `node-overview.ts` 从 `/state` 纯派生 `installedServices`——包含 `khc-agent`、已安装的 `caddy`（`caddy-site.status.installed === true` 或服务单元处于 active/failed；未安装 Caddy 的纯 Tunnel 节点不误报）、`app-catalog` 已安装托管应用实例（如 `sing-box`、`magpie`）及已安装的扩展组件（如 `node-exporter`），状态统一映射为 `运行中` / `失败` / `已停止` / `未读取`。**点击即跳详情**：systemd 服务跳 `/hubs/:id/ops?unit=<unit>`（`HubOpsPage` 读取 `?unit=` 打开对应服务日志/详情抽屉），托管应用跳 `/hubs/:id/sites?installed=<manifestId::instance>`（直接打开 `InstalledAppDrawer`），扩展组件跳 `/hubs/:id/apps/<app>`。
  3. **隧道节点（按需显示）**：仅当 `overview.peers.enabled && overview.peers.items.length > 0` 时渲染该分组，展示各启用 Peer 的名称与状态（`在线` / `离线` / `未读取`）；**点击跳转 `/hubs/:id/wireguard?drawer=peer:<name>` 直接打开该 Peer 详情抽屉**。无 Peer 时隐藏整组。

## 3. 核心冻结说明、范围与不做

- **核心修改必要性说明（`AGENTS.md §3.2 / §6`）**：
  - `migrations/0017_node_location.sql`、`packages/contracts`、`apps/api/src/db/d1/{nodes,rows}.ts`、`apps/api/src/routes/nodes.ts`：`location` 与既有 `expires_at` 同属核心节点元数据；`GET /nodes/geoip` 为无节点连接的辅助查询；探针/概况回填不触及应用细节。
  - `agent/khc/state.py`：`host.publicIp` 仅反映主机公网出口身份，不引用任何具体应用名。
  - `apps/api/src/lib/node-overview.ts`：属 `AGENTS.md §6` 授权的编排纯派生层，仅在读 `/state` 时汇总 `publicIp` 与 `installedServices`（不连节点、不写库、不读 secrets）。
- **明确不做**：不将实时 `publicIp` 持久化到 D1；不增加常驻探测 Cron / 心跳；不在抽屉内新增第二层 Dialog；不修改证书 14 天续期阈值。

## 4. 实施批次

### 批次 B1：数据模型、公网 IP 探测、归属地识别与节点表单（后端 + Agent + 表单）

- **改动范围**：`migrations/0017_node_location.sql`、`packages/contracts/src/index.ts`、`agent/khc/{state,util}.py`、`apps/api/src/lib/{geoip,node-overview}.ts`、`apps/api/src/domain/repos.ts`、`apps/api/src/db/d1/{nodes,rows}.ts`、`apps/api/src/routes/nodes.ts`、`apps/web/src/apps/node-settings/{AccessForm,AccessCard}.tsx`、`docs/design-v3.md`。
- **验收标准**：创建/编辑节点可设置与清空 `expiresAt`、`location`；IP 自动识别按钮与首次 `publicIp` 自动回填 `location`（不覆盖手动值）生效；`./scripts/verify.sh`（含 D1 迁移演练）全绿。
- **必测项**：Agent `publicIp` 缓存/超时/私网过滤单测、`migrations.test.ts`、`node-location-ip.test.ts`（mock GeoIP，零真实联网）、`AccessForm` 到期与位置交互烟测。
- **是否 bump**：是，按 `release.md §2` bump 面板 minor 版本与 Agent `VERSION`（按合入时最新 `main` 顺延）。

### 批次 B2：全局概览位置/30天到期提醒与节点概况双卡片重构（前端 + 文档）

- **改动范围**：`apps/web/src/registry/thresholds.ts`（`NODE_EXPIRY_WARN_DAYS = 30`）、`apps/web/src/patterns/{NodePresentation,HubCard}.tsx`、`apps/web/src/pages/{OverviewPage,HubOverviewPage,HubOpsPage}.tsx`（`?unit=` 直达抽屉）、`apps/web/src/apps/caddy/page.tsx`（`?installed=` 直达抽屉）、`apps/web/src/i18n/zh.ts`、`docs/ui-redesign/page-specs.md`、`CHANGELOG.md`。
- **验收标准**：首页节点卡展示主机位置与到期状态（`>30` 天中性日期、`≤30` 天琥珀警示并进分诊条）；节点概况右卡替换受管服务为 `IP 地址` + `到期时间`，左卡「服务与应用」三组统一「名称 + 状态」展示且点击直达详情抽屉；附浅色、深色、390px 截图与四态说明；`./scripts/verify.sh` 全绿。
- **必测项**：`thresholds.test.ts`、`HubCard.test.tsx`、`OverviewPage.test.tsx`、`hub-overview.smoke.test.tsx`、`HubOpsPage`/`caddy` 深链抽屉测试。
- **是否 bump**：是，按 `release.md §2` bump 面板版本并更新 `CHANGELOG.md`。

## 5. 待拍板项

- **P-1 主机位置获取方式**：推荐 **A（IP 自动识别回填 + 添加/编辑节点表单可手填覆盖）**；备选 B（仅表单手填，不做 GeoIP 自动识别）。
- **P-2 公网 IP 探测来源**：推荐 **A（Agent 进程内 1h 缓存探测真实出站公网 IP + IP 直连兜底，Tunnel/橙云旧 Agent 显示「未探测」）**；备选 B（Worker 侧 DoH 解析域名）。
- **P-3 到期 1 个月提醒口径**：推荐 **A（仅节点到期提前 30 天提醒、远期显示 `到期 YYYY-MM-DD`，证书保持 14 天续期阈值）**；备选 B（证书临期一并改为 30 天）。
- **P-4 左卡「服务与应用」分组范围**：推荐 **A（固定「应用 / 服务 / 按需隧道节点」三组，点击直达抽屉；端口转发保留在顶部指标条与网络页）**；备选 B（有转发规则时在左卡底部增加「端口转发」第四组）。
