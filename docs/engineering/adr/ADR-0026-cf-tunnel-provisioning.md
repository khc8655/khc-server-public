# ADR-0026: 面板经 Cloudflare API 建隧道，与域名管理共用一条凭据

- 状态：已接受
- 日期：2026-12-24
- 决策者：主人
- 关联：ADR-0012、`docs/cf-dns.md`、`docs/runbook/node-onboarding.md` §4.1

## 背景

接入方案 B（Cloudflare Tunnel）目前只在面板保存「域名 / 源站端口 / Token」（`migrations/0010_node_access.sql`、`apps/api/src/routes/tunnels.ts`），不调用 Cloudflare API。每加一台 Tunnel 主机，主人都要先在 Cloudflare 控制台手工完成：

1. 新建隧道；
2. 添加 Public Hostname，源站类型必须选 `HTTP://127.0.0.1:<originPort>`（选成 HTTPS 会 502）；
3. 确认解析是已代理的 `CNAME <tunnelId>.cfargotunnel.com`，没有残留 A 记录；
4. 复制 Token 粘贴进面板。

一台主机必须独占一条隧道：同一 Token 装在两台机器上会被当成同一隧道的多个副本，请求随机落到其中一台，HMAC 与 `/state` 都会错乱。所以这四步每台新主机都要重做一遍，是添加节点流程里唯一必须离开面板的环节。

`docs/cf-dns.md` 现行规则是 Cloudflare 凭据只用区域级权限、「绝不用 Account 级 Token」。而建隧道只能用账户级的 `Cloudflare Tunnel → Edit`。

## 选项

| 选项 | 做法 | 利 | 弊 |
|---|---|---|---|
| A 维持现状 | 继续手工建隧道、粘 Token | 零改动；凭据保持纯区域级 | 每台主机都要离开面板做四步，源站类型与 CNAME 易配错 |
| B 引入现成项目 | 部署 [eooce/Cloudflare-Tunnel-Panel](https://github.com/eooce/Cloudflare-Tunnel-Panel)（单文件 Worker）或 cfui / DockFlare 等主机常驻服务 | 功能现成 | 前者 GPL-3.0，代码不能并入 MIT 仓库，且是带独立登录的第二套面板，接不进「添加节点」流程；后者违反「不加常驻服务」 |
| C 面板内实现，隧道单独一类凭据 | Worker 调 Cloudflare API；隧道 Token 与 DNS Token 分开保存 | 可单独吊销 | 两条凭据存在同一 D1、同一 `MASTER_ENC_KEY` 下，Worker 或主密钥被攻破时同时泄露，隔离收益很小；主人要多建、多维护一个 Token |
| **D 面板内实现，与域名管理共用凭据（选定）** | 在「设置 → 账号」的现有凭据上可选追加 `Cloudflare Tunnel → Edit`；Worker 调 API 完成建隧道、写路由、建 CNAME、取 Token | 一条凭据覆盖全部 Cloudflare 操作；隧道 CNAME 本来就要用该凭据的 DNS 权限 | 凭据泄露时额外暴露账号内所有隧道（可列出、删除、读取其 Token）；账号里有与面板无关的隧道时影响面更大 |

## 决策

### 1. 凭据与权限

- 凭据仍在「设置 → 账号」维护，一个 Cloudflare 账号一条。权限为区域级 `Zone → Zone → Read`、`Zone → DNS → Edit`，加**可选**的账户级 `Cloudflare Tunnel → Edit`。除这一项外仍不允许任何账户级权限，`docs/cf-dns.md` 的「绝不用 Account 级 Token」同步改为此口径。
- `/zones` 返回的 `account.id` 记入每个 Zone 引用（`settings.cf_dns_accounts` 整行加密 JSON，加字段无需迁移）。隧道建在所选 Zone 所属的 Cloudflare 账号下，凭据跨多个账号时也不歧义。
- 保存或刷新凭据时，以 `GET /accounts/{id}/cfd_tunnel?per_page=1` 探测隧道读权限，结果作为 `tunnelCapable` 返回。Edit 权限在首次建隧道时才实际验证，与现有 DNS Edit 的处理一致。不具备隧道权限的凭据照常用于域名管理，添加节点时只显示手工填 Token。

### 2. 一键建隧道

新增 `POST /api/v1/tunnels/provision`（凭据、Zone、子域名、名称、源站端口），Worker 依次：

1. 查 Zone 内同名记录，已存在即返回 409，不碰隧道；
2. `POST /accounts/{id}/cfd_tunnel`，`config_src: cloudflare`（远程托管）；
3. `PUT .../cfd_tunnel/{id}/configurations`，ingress 固定为 `<hostname> → http://127.0.0.1:<originPort>` 加末尾 `http_status:404`；
4. 建已代理的 `CNAME <hostname> → <tunnelId>.cfargotunnel.com`；
5. `GET .../cfd_tunnel/{id}/token`，以现有 AAD `tunnels.token_enc` 加密落库。

第 3–5 步任一失败，按逆序删除已建的 CNAME 与隧道后返回明确错误，不留半成品。正常路径 5 个子请求，含补偿最多 7 个，远低于 Workers 上限。

### 3. 选用与导入

- 添加节点的 Tunnel 模式分「新建隧道」与「选择已有」两条路。「选择已有」沿用现有下拉。
- 「设置 → 隧道」新增「从 Cloudflare 导入」：列出账号内远程托管且 ingress 指向 `127.0.0.1` / `localhost` 的隧道，选中后取 Token 落库，免手工粘贴。
- 手工填 Token 的入口保留，作为没有隧道权限时的兜底。

### 4. 清理

- `tunnels` 表记录面板建的或导入的 Cloudflare 隧道 ID、Zone 与 CNAME 记录 ID。手工填 Token 的旧行这些列为空，面板**永不**删除它们在 Cloudflare 侧的资源。
- 删除节点的确认抽屉列出关联隧道与 CNAME，默认勾选一起清理。前端先删节点，再调 `DELETE /tunnels/:id?cleanup=1`，节点核心路由不改。Cloudflare 侧因隧道仍有活跃连接拒绝删除时，面板保留该隧道行并提示先停 `cloudflared`，节点删除不受影响。

### 5. 不做

隧道在线状态监控与告警、多条 ingress 路由编辑、私有网络路由、Access 应用管理、Token 定时轮换。

## 影响 / 迁移 / 回滚

- **契约**：`packages/contracts` 新增 provision / import / 远端隧道列表的请求与响应；`tunnelSchema` 增加 `managed`；`cfDnsAccountSchema` 增加 `tunnelCapable`。只做加法。
- **D1**：新增 `migrations/0021_tunnel_cf_refs.sql`，给 `tunnels` 加可空列 `cf_tunnel_id`、`cf_account_id`、`credential_id`、`zone_id`、`dns_record_id`，不改既有列。
- **路由**：只改扩展路由 `tunnels.ts`，另增 `lib/cf-tunnel.ts`；冻结核心路由与 `agent/` 不动。
- **前端**：`AccessForm` Tunnel 区块与「设置 → 隧道」，均在既有抽屉与页面类型内，不新增页面、不在抽屉内弹 Dialog。
- **文档**：`docs/cf-dns.md`（权限）、`docs/runbook/node-onboarding.md` §4.1、`docs/design-v3.md` 扩展路由表与迁移表。
- **版本**：面板 minor（新增能力）；Agent 不变。
- **回滚**：回退 Worker 即可。新增列可空，旧代码忽略；已建隧道照常运行，回退后仍按旧方式手工管理。

## 验证

- API 单测（注入 mock fetch）：建隧道成功路径；同名记录预检 409 且不建隧道；第 3、4、5 步分别失败时的补偿删除；凭据隧道能力探测；导入过滤只留回环源站的远程托管隧道；清理遇活跃连接时的错误与保留行为；手工 Token 行永不触发远端删除。
- 前端单测：Tunnel 模式两条路径切换、无隧道权限凭据的降级显示、删除节点抽屉默认勾选清理。
- `ego-browser` 真实浏览器走通：新建节点 → 一键建隧道 → 生成安装命令；删除节点并清理。
- 真机：用主人的 Cloudflare 账号建一台 Tunnel 节点，安装后 `/state` 200，再删除并确认 Cloudflare 侧隧道与 CNAME 已清理。
