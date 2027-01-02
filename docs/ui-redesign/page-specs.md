# 全站页面规范（page-specs）

> 状态：现行 ｜ 最后核验：2027-01-02 ｜ 关联：[ui-guidelines.md](ui-guidelines.md)、AGENTS.md §3、ADR-0018
> 本文只规定**路由映射、页面类型归类、请求预算与交互红线**；卡片内部具体字段、列定义与文案细节以代码为准，局部调整无需改本文。
> 页面类型代号见 [ui-guidelines.md](ui-guidelines.md)：A 分诊概览 / B 列表对象 / C 单对象详情 / D 配置表单 / E 运维动作 / L 登录。

---

## 0. 路由总表

| # | 路由 | 页面组件 | 定位 | 页面类型 |
|---|---|---|---|---|
| 1 | `/login` | LoginPage | 登录入口 | L |
| 2 | `/` | OverviewPage | 集群分诊概览 | A |
| 3 | `/hubs` | HubsPage | 节点列表与创建（一级导航入口） | B |
| 4a | `/settings?tab=domain` | SettingsPage + CloudflarePanel | Cloudflare 账号与其域名（默认页；`?tab=accounts/domains/cloudflare` 同落此处） | B + D |
| 4b | `/settings?tab=certs` | SettingsPage + Certs | 全局证书库与签发（默认 `?drawer=`） | B + D |
| 4c | `/settings?tab=tunnels` | SettingsPage + CloudflarePanel + Tunnels | 所选账号下的隧道 | B + D |
| 5 | `/settings?tab=manifests` | SettingsPage + AppManifests | 应用管理（清单库与只写凭据；旧 `?tab=catalog` 兼容） | B + D |
| 6 | `/settings?tab=keys` | SettingsPage + SshKeys | 全局 SSH 密钥库 | B + D |
| 7 | `/settings?tab=system` | SettingsPage | 兼容回落到证书库（4b） | — |
| 8 | `/certs` | CertificatesPage | 302 重定向到 `/settings?tab=certs` | — |
| 9 | `/dev/gallery` | GalleryPage | 组件样式展板（不进导航） | — |
| 10 | `/hubs/:id` | HubOverviewPage | 节点概况（聚合 `/overview` + 10s 快照） | A |
| 11 | `/hubs/:id/sites` | caddy/page.tsx | 节点「应用」页（反代/监听/静态与跳转/证书；支持 `?drawer=`/`?installed=`） | B + 抽屉 |
| 12 | `/hubs/:id/apps` | — | 302 重定向到 `/hubs/:id/settings?tab=components` | — |
| 13 | `/hubs/:id/apps/:app` | AppPage | 扩展组件详情（归属「设置 → 组件」） | C + D |
| 14 | `/hubs/:id/wireguard` | wireguard/page.tsx | 节点「网络」页（Peer + 端口转发 + Peer 运维；无 WG 且 0 转发时隐藏入口） | B + 抽屉 + E |
| 15 | `/hubs/:id/ops` | HubOpsPage | 节点「主机」运维页（支持 `?unit=&user=` 直达日志抽屉） | E |
| 16 | `/hubs/:id/settings` | node-settings/page.tsx | 节点「设置」页（Agent 与接入 / 组件；`?tab=`/`?action=`） | D |
| 17 | `/hubs/:id/services`、`forwards`、`peers`、`certs` | — | 旧路由 302 重定向到 `/sites`、`/wireguard`、`/sites?tab=certs` | — |

全局 3 页 + 节点最多 5 个一级 Tab（概况 / 应用 / 按需网络 / 主机 / 设置）+ 组件详情页 + 登录页。

---

## 1. 全局层页面

### 1.0 全局外壳
- 全站唯一一条顶栏：品牌标 / 节点切换下拉（全局页「全部节点」，节点页当前节点；切换保持子路由）+ 单排导航 + 搜索（⌘K）、任务、主题、账户。全局页导航为 概览 / 节点 / 设置；节点页为 概况 / 应用 / 按需网络 / 主机 / 设置。
- ≤639：导航与节点直达列表、[创建节点] 收进抽屉。
- **节点上下文（`/hubs/:id/**`）**：顶栏显示「任务」只读抽屉入口（直读 10s 快照的 `tasks` 字段，不新增请求）；顶栏右侧（搜索左边）是连接通道指示 + 快照时间 + [刷新状态]（唯一整页刷新）；<1200 只留指示与刷新图标，时间在指示弹层里；<768 指示只留圆点、账户只留图标；≤639 改为内容区首行。

### 1.1 `/login` 登录页（类型 L）
- 居中窄卡 `LoginShell`（密码输入 + [登录]），无导航，错误就地 `InlineError`。

### 1.2 `/` 全局概览（类型 A）
- **结构**：状态标题（按实况写在线/离线数）+ 一行内联摘要（0 计数不显示，含面板版本）+ 次操作 [刷新状态] → 「需要处理」待办卡（超过 4 项可折叠，0 待办隐藏）→ 批量 Agent 升级提示与进度 → 4 个筛选按钮 + 搜索 + 「管理节点 →」→ 按名称首字母自然排序的 3 列 `HubCard`（与导航抽屉、节点切换下拉同序，探活状态变化不重排）。卡片右上最多 1 个徽标，无问题时显示厂商/地区；填了到期时间的节点在卡片下段显示剩余天数；证书不上首页卡片，临期证书只进「需要处理」。只做分诊与进节点，不放创建按钮与明细列表。
- **请求预算**：挂载并发触发 `GET /nodes` + `GET /certs/expiring`，列表就绪后按节点并发 `POST /nodes/:id/probe`（并发上限 6，快的先渲染）。结论 5 分钟内复用（换页、切标签页、刷新浏览器都不重探），重探时保留上次结果；离线节点按 60/120/240s 仅复核 3 次；不做常驻轮询（ADR-0014）。
- **状态标题**：有任一结论就按结论写，未返回的节点数进摘要；一个结论都没有时才写「正在探测节点…」。摘要里的「最近探测」取最旧的一条结论。

### 1.3 `/hubs` 节点列表（类型 B）
- **结构**：节点对象表 + 页头 [＋ 创建节点] / [刷新状态]。创建/重装共用 `AccessForm` + `NodeInstallPanel`；行内删除走 L3 确认（输入节点名解锁）且默认生成卸载脚本、不默认删 DNS。
- **刷新边界**：与概览共用探测结论与规则（§1.2）。

### 1.4 `/settings` 全局设置（类型 B + D）
- **结构**：左侧目录 4 段（Cloudflare / 证书库 / 应用管理 / SSH 公钥；≤1023 折成顶部换行分段），每段使用单一对象表 + 页面级唯一右抽屉，危险删除走页面级 ConfirmAction（抽屉内不弹 Dialog）。
- **Cloudflare 段**：账号是第一层对象（多账号时 Segmented 切换，当前账号一张账号卡），下面用 Segmented 切「域名 / 隧道」各一张对象表；手工隧道与所属账号已删除的隧道归「未关联账号」（仅存在时出现）。页头主操作随视图为「添加账号」或「添加隧道」。

### 1.5 `/certs` → 302 `/settings?tab=certs`
- 过渡重定向，保留兼容旧外链。

---

## 2. 节点层页面

### 2.1 `/hubs/:id` 节点概况（类型 A）
- **结构**：无可见页头（节点名与状态在顶栏）→ 鉴权失败或未安装提示 → 待办卡（受管失败单元 / 应用异常 / 离线 Peer / 临期证书与节点 / Agent 可升级）→ 非对称双卡：左「工作负载」（非零计数带 + 已发布应用 / 受管服务 / Peer / 端口转发可点击行）、应用行直接给访问地址（可打开、复制），端口转发行给「公网 IP:端口」（可复制）；右「主机状态」（CPU/内存/磁盘条 + 系统、接入地址（可复制，明文接入带提示）、接入证书、公网地址、Agent 版本、厂商、到期等键值行）。
- **请求预算**：进入仅发 1 次 `GET /api/v1/nodes/:id/overview`（后端聚合 D1 + `/state` 并回填缓存，不再发 `/state`/`/apps/*`/`/certs`）+ 独立 10s `/snapshot`。

### 2.2 `/hubs/:id/sites` 应用（类型 B + 抽屉表单）
- **结构**：按需分段 [应用 | 静态与跳转 | 证书] + 单一应用/站点主表（未发布监听端口收在下方卡片）+ `SiteDrawer` / `InstalledAppDrawer` / `InstallAndPublishDrawer`（互斥单一抽屉，支持 `?drawer=site:<name>` 与 `?installed=<id>::<instance>` 深链）。

### 2.2a `/hubs/:id/services` → 302 `/hubs/:id/sites`
- 过渡重定向，扩展组件在 `/settings?tab=components`。

### 2.3 `/hubs/:id/apps/:app` 应用详情（类型 C + D）
- 页头版本状态 + 4 Tabs（配置 SaveBar / 变更 / 任务 / 历史 L2 回滚）；install/uninstall 先关抽屉再 L2 确认。

### 2.4 `/hubs/:id/wireguard` 网络（类型 B + E 抽屉）
- **结构**：Peer 主表（新建后同屏二维码/导出，行内「运维」打开 PeerOpsPanel 抽屉）+ 下方「端口转发」卡。纯网关且 0 Peer 时隐藏 Peer/WireGuard UI。

### 2.5 `/hubs/:id/ops` 主机运维（类型 E）
- **结构**：左侧分组目录（运行态：服务 / 进程 / 端口；安全：防火墙 / SSH 访问；维护：定时任务 / 系统优化；末尾「诊断检查」）→ 右侧 5 格健康卡 + 当前分段工作区卡 + 底部折叠卡（近 24 小时日志错误、nftables 实况）→ 全页唯一右抽屉（支持 `?unit=&user=` 打开单元日志抽屉或 `?seg=ports` 直达）；不周期拉取 `/state`。
- **服务分段**（ADR-0027）：卡头内联文本 Tab「面板安装 / 常见服务 / 云厂商组件 / 可精简系统服务」；服务目录表（服务、状态、端口、内存、`⋯`），行点击开服务详情抽屉；进程详情与监听端口行的「管理所属服务」跳到同一抽屉。Caddy 与 cloudflared 的抽屉含版本、检查更新与升级（ADR-0028）。「云厂商组件」仅检测到时出现，表里只列能停用、启用或卸载的，其余在表下写明原因；停用 L2、卸载 L3（ADR-0029）。旧 Agent 回落到运行中/失败列表并提示升级。

### 2.6 `/hubs/:id/settings` 设置（类型 D）
- **结构**：左侧目录 2 段（Agent 与接入 / 组件；≤1023 折成顶部换行分段），支持 `?tab=`、`?action=install` 直达；复用 `AccessCard`、`NodeInstallPanel`、`ModeCard` 与组件表。

### 2.7 已合并旧路由（302 过渡）
- `/services` → `/sites`；`/apps` → `/settings?tab=components`；`/forwards`、`/peers` → `/wireguard`；`/certs` → `/sites?tab=certs`。
