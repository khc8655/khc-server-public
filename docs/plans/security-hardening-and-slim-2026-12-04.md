# 全站安全加固与架构瘦身（提案）

> 状态：已拍板 ｜ 最后核验：2026-12-04 ｜ 关联：`docs/security-boundaries.md`、`docs/design-v3.md`、`docs/host-ops.md`

> 2026-12-04 已拍板：P-1=A / P-2=A / P-3=A，按 B1 → B2 → B3 → B4 推进；基于 `main`（`0c0cc86`，面板 `0.49.1` / Agent `0.13.0`）按批次开开发 PR。

---

## 1. 背景与目标

基于 `main`（`0c0cc86`，面板 `0.49.1` / Agent `0.13.0`）对全仓约 `10.4 万行` 生产代码做代码级安全与架构审查，核心发现是**过度工程与高危安全缺口高度同源**：

1. **信任链矛盾与本地提权**：
   - Agent 升级虽有离线 Ed25519 签名（`release_verify.py`），但在线 `app_manifests`（`runtimeMode="root"` 经 `systemd-run` 跳出沙箱）、演练残留 `node_exporter.py`（允许无 SHA256 任意下载以 `root` 执行）、WireGuard 自由文本 `PostUp` 等敞开了未签名 `root` 代码执行通道；
   - `app_manifests.py` 在降权用户 `khc-app-*` 拥有的目录内以 `root` 跟随符号链接执行 `os.chown` 与读取 `.result.json`，可导致降权用户提权 `root` 或跨应用窃取 `0600` 机密；
   - Peer 节点 `sudoers` 保留 `SSH_ORIGINAL_COMMAND` 而本机 `khc_host.py` 未校验 Peer 角色动词白名单，`khcops` 可在本地直接提权 `root`。
2. **控制面鉴权、加密与传输缺口**：
   - `Server-Timing` 响应头在 401 登录失败时暴露精确 D1 查询次数（口令错 `n=1`、口令对但 TOTP 错 `n=2`），击穿双因素掩护；
   - 国内第三方 CDN 回源 `*.workers.dev` 拓扑下，按源 IP 限流会把共享回源 IP 连同管理员一起 429 锁死，而直连 `workers.dev` 轮换 IPv6 可绕过单 IP 限流；后端已强制校验 TOTP 但前端 `LoginForm.tsx` 无验证码输入，一旦开启 TOTP 即永久自锁死；
   - Manifest v2 Hook URL 模板替换未做 URL 编码，失陷节点可通过 `installedFacts` 注入 `../` 借 Worker 高权限凭据越权调用第三方 API；
   - `node-client.ts` 默认跟随 `307/308` 重定向（可能外泄 `$cert` 私钥与 `$dnsCred`）且无响应体字节上限，`tcp-fetch.ts` 未拦截 CRLF 头注入；`PATCH /nodes/:id` 改 `tunnelEndpoint` 漏调生产 TLS 校验，`secure-channel.ts` 未拦明文 HTTP 传输应用口令与 WG 私钥；
   - D1 全库 AES-GCM 共用单一密钥且无 `additionalData`（AAD）绑定，跨表/跨行拷贝密文可被合法解密；SPA 仅配了 `frame-ancestors 'none'`（缺 `script-src 'self'` CSP），且 `<Link>` 未拦截 `javascript:`/`data:` 协议。
3. **节点可用性与高复杂度包袱**：
   - Agent 全局 64 并发槽位可被公网未鉴权 `/health` HTTP/1.1 Keep-Alive 连接零成本占满；Caddy 静态站点目录可被配到 `/etc/caddy/khc-certs` 或 `/var/lib/caddy` 暴露 TLS 私钥；`Kernel._safe_path` 缺 `realpath` 白名单；WireGuard `client_config`/`peer_install_script` 的 `allowedIps` 存在换行/heredoc 注入；
   - 控制面双层 D1 `Proxy`（`d1-session` + `timing`）、前端 940 行 `SnapshotLoop` 跨标签选主、`registry/actions.ts` 8 个零读取字段、8 处重复任务轮询与单包 `1.2 MB` 急切加载均违背「月均打开 ~10 次轻量遥控器」定位。

**目标**：在不破坏国内 CDN 访问体验与既有核心运维能力的前提下，分 4 个独立批次彻底封堵全部高/中危安全漏洞，并砍掉冗余自研层与在线动态脚本入口。

---

## 2. 核心架构方案对比与推荐

| 议题 | 方案对比 | 结论与推荐（已对齐主人方向） |
|---|---|---|
| **1. 面板入口鉴权** | A：**保留自建「口令 + TOTP」**，改全局失败限流、删 `Server-Timing`/`d1-session`、补齐前端 TOTP 与防重放<br>B：接入 Cloudflare Access 边缘零信任 | **选 A**。面板前置国内 CDN 时，CF Access 会 `302` 跳往海外 `cloudflareaccess.com`（国内慢/超时）、引发回源 Host/Cookie 冲突并阻断静态资源缓存；自建轻量双因素 + 全局失败限流完全独立于边缘拓扑，既防爆破又不误锁 CDN 回源 IP。 |
| **2. Peer 节点管理** | A：**保留「Peer 零常驻进程 + Hub 经 WG 按需 SSH 调静态脚本」**，锁死 `--peer` 角色白名单并简化子进程调用<br>B：Peer 安装常驻 `khc-agent`（走 Tunnel 或 WG 中继） | **选 A**。国内连 CF 慢且 Peer 多在 NAT 后，零守护进程的 WG+SSH 静态脚本最省内存、无常驻崩溃/升级负担；只需在 `authorized_keys`/`sudoers`/`khc_host.py` 本机强制 `--peer` 动词白名单并删掉进程内双执行分支，即可兼顾安全与极简。 |
| **3. 应用清单机制** | A：**下线在线编辑与 D1 CRUD，收敛为仓库 `apps/manifests/` 只读代码适配 + CI Ed25519 签名 + Agent 验签**<br>B：保留面板在线增删改未签名 bash 脚本 | **选 A**。应用数量少且均经仓库代码审查；复用现有 `AGENT_RELEASE_SIGN_KEY` 在构建期签名、Agent 复用 `release_verify.py` 公钥验签后执行，零额外密钥成本即可把托管应用纳入离线签名信任链，彻底根除未签名脚本 RCE。 |
| **4. 裸 IP 直连** | A：**暂保留 `tcp-fetch.ts`，原地做安全加固**（后续逐步淘汰）<br>B：立即删除 `tcp-fetch.ts` 强制全域名/Tunnel | **选 A**。当前仍需保留裸 IP 接入过渡，通过禁 CRLF、禁 `3xx` 自动跟随、拦私网/元数据 IP 及收紧明文通道禁传密钥，先把风险压到最低。 |

---

## 3. 范围与不做

- **本次包含**：控制面鉴权/加密/传输/Hook 安全加固、节点 Agent 与适配器提权/注入/DoS 修复、应用清单只读签名化与内置清单固定 SHA256、前后端与脚本无损减重。
- **本次不做**：
  1. 不接入 Cloudflare Access，不改动 `workers_dev = true` 与第三方 CDN 回源拓扑；
  2. 不在 Peer 节点新增常驻守护进程或 Cloudflare Tunnel 依赖；
  3. 暂不移除裸 IP 连接能力（`tcp-fetch.ts`）；
  4. 不新增 UI 页面类型、色板、字号或导航层级（登录页 TOTP 与顶栏「全部登出」严格复用既有 L 类登录卡与 Topbar 用户菜单范式）。

---

## 4. 实施批次（遵循「先面板，后 Agent」滚动兼容）

### B1：控制面、传输层与前端安全加固（不动 Agent）

- **改动范围**：
  - **鉴权与双因素闭环**：删除 `apps/api/src/lib/timing.ts`、`middleware/timing.ts`、`lib/d1-session.ts`、`middleware/d1-session.ts`；`auth.ts` 登录限流改为**全局仅计失败次数**（`login:global:fail`，成功不计入），`rate-limit.ts` 移除无用 KV 分支并限制内存兜底 `Map` 容量；`totp.ts` / `settings.ts` 增加 `auth.totp_last_step` 防重放与 `/auth/totp/*` 限流；前端 `LoginForm.tsx`、`SettingsPage`、`AppShell` 补齐 TOTP 验证码输入、TOTP 启用/禁用抽屉与「全部登出」，`router.tsx` 在 401 时执行 `queryClient.clear()`，`AgentCommandDrawer` 一次性 token 改用掩码组件。
  - **传输与 Hook 防护**：`node-client.ts` 强制 `redirect: 'manual'`（拒绝 `3xx`）、流式限制 `fetch` 响应体上限（`2 MiB`）、本地 `TypeError` 不回退 TCP；`tcp-fetch.ts` 拒绝含 `[\r\n\0]` 的请求行/头及冲突 `Content-Length`；`packages/contracts` 收紧 `idempotencyKey` 正则并拒绝生产环境私网/回环/元数据 IP；修复 `nodes.ts` `PATCH` 修改 `tunnelEndpoint` 漏调 `assertProductionTls`；扩展 `secure-channel.ts` 拒绝在明文 `http://` 上下发 `runtimePassword`、`secret: true` 参数及读取 WG 私钥；`manifest-v2.ts` / `manifest-lifecycle.ts` 对 Hook URL 模板变量强制 `encodeURIComponent` 并校验 `installedFacts`；`/bootstrap/tls` 改为先源 IP 限流 + 先验 HMAC + D1 原子登记 nonce。
  - **加密、响应头与 CI**：`crypto.ts` 新增 `enc:v3:<keyId>:` 绑定 `table|column|rowId|keyId` AAD 并以 HKDF 派生子密钥（兼容读取存量 `v2` 密文，移除 `db/d1/apps.ts` 明文 JSON 回退）；`/api/v1/*` 统一默认 `Cache-Control: private, no-store` 与 `X-Content-Type-Options: nosniff`，CSRF 校验完整 `origin`；前端将 `index.html` 内联主题脚本迁为外部静态脚本，启用严格 CSP（`default-src 'self'; script-src 'self'` 等）与 `Referrer-Policy: no-referrer`；`primitives.tsx` `<Link>` 与 `normalizeResultCards` 强制白名单 `https?://`；关闭 `vite.config.ts` 生产 `sourcemap`，`/dev/gallery` 仅 `DEV` 加载；`.github/workflows/ci.yml` 补顶层 `permissions: contents: read` 并锁死全部 Action 40 位 Commit SHA；同步更新 `docs/security-boundaries.md`。
- **验收标准**：401 登录不再返回 `Server-Timing`；开启 TOTP 后可从 Web 正常登录、重放同一验证码被拒；含 `\r\n` 的 `idempotencyKey`、`307` 重定向、`../` Hook 变量、`javascript:` 卡片链接均被拦截；存量加密数据无感兼容读取、新写入为 `enc:v3` 带 AAD。
- **必测项**：先补上述漏洞的失败单测再修复；`./scripts/verify.sh` 全绿；登录页与设置安全区附浅色、深色、390 宽截图与四态说明。
- **发版类型与 bump**：类型 P + U；面板 **minor bump** + `CHANGELOG.md`（Agent 不变）。

### B2：节点 Agent 与适配器安全加固

- **改动范围**：
  - **HTTP 与鉴权**：`agent/khc/http.py` 默认关闭 HTTP Keep-Alive（`close_connection = True`）、增加单连接墙钟超时、固定 `TLSVersion.TLSv1_2` 下限、`X-Khc-Self-Check` 仅限回环地址生效；`auth.py` 校验签名必须为 64 位小写 hex（消除非 ASCII `TypeError` 500）。
  - **内核、机密落盘与生命周期**：`kernel.py` `_safe_path` 落地 canonical `realpath` 写盘白名单，全仓 `os.chown` 统一 `follow_symlinks=False`；`tasks.py` 与 `state.json`/备份落盘前剥离证书明文 `keyPem`；`adapters.py` `Ctx.download` 改用 `0600` `mkstemp` 并限制 `https://`；删除演练残留 `agent/adapters/node_exporter.py`（及前端 `apps/web/src/apps/node-exporter/` 4 行占位页）；`upgrade.py` 与 `install.sh` 统一使用 `parse_tokens` 解析多行/注释 token（消除看门狗误回滚），`uninstall.sh` 移除 `pkill -f`。
  - **Peer / WireGuard / Caddy**：`host_ops.py` 在 Peer 接入命令的 `authorized_keys` 与 `sudoers` 锁死 `/usr/local/sbin/khc-host --peer`，`khc_host.py` 在 `--peer` 模式下本机强制拦截非 `PEER_SAFE_WRITE_VERBS` 动词，并将 `self` 调用统一收敛为子进程执行（删除进程内动态加载拼接分支）；`wireguard.py` 在 `build_client_conf` 强制归一化 `allowedIps`（阻断换行与 `KHC_WG_CONF` heredoc 逃逸）、拦截域名 endpoint 开启 `egress="all"` 造成路由自环，并按 P-2 收敛自由文本 `PostUp/PostDown`；`caddy_site.py` 限制静态站点 `root` 在 `/var/www/`（`realpath` 校验）及访问日志在 `/var/log/caddy/`；同步更新 `docs/host-ops.md` 与 `docs/security-boundaries.md`。
- **验收标准**：64 并发 `/health` 连接不再占死槽位；Peer 本机 `khcops` 伪造 `SSH_ORIGINAL_COMMAND=keys.add`（root）或 `cron.set` 被拒绝；`allowedIps` 注入、Caddy 越界静态目录、非白名单写盘均报 400 拒绝；多行 token 下 Agent 升级看门狗正常通过。
- **必测项**：先补 Python 失败单测再修复；`python3 -m unittest discover -s agent/tests -t agent`、`install-lifecycle-test.sh`、`./scripts/verify.sh` 全绿。
- **发版类型与 bump**：类型 A（含前端删占位页 P）；**Agent minor bump** + **面板 patch bump** + `CHANGELOG.md`。

### B3：应用清单只读化、目录隔离与离线签名闭环

- **改动范围**：
  - **内置清单加固**：`apps/manifests/magpie` 与 `sing-box` 锁定明确上游版本、补齐下载产物 `sha256sum -c` 强校验、镜像参数强制 `^https://`、修复 `magpie` 密钥文件 `umask 077`、校验 systemd unit 变量无换行、收敛卸载清理目录。
  - **控制面只读化与构建期签名**：扩展构建发布脚本，在 CI 构建期用 `AGENT_RELEASE_SIGN_KEY` 对仓库 `apps/manifests/*/manifest.json` 规范化载荷生成 Ed25519 签名并打包为内置只读清单；`apps/api` 下线 `POST/PUT/DELETE /api/v1/app-manifests*` 与 v1 转换兼容层，`GET /api/v1/app-manifests` 直接返回内置只读清单，下发安装/升级/卸载时注入 `manifestSignature`（旧 `0.13.x` Agent 忽略未知参数保持滚动兼容）；前端移除设置页「导入/新建/编辑/删除应用清单」抽屉与入口，保留只读目录浏览、应用凭据配置及节点侧安装/升级/卸载体验。
  - **Agent 验签与临时目录隔离**：`agent/khc/app_manifests.py` 移除 `recipe_*` v1 兼容分支，执行前强制使用 `release_verify.py` 内置公钥校验 `manifestSignature`（未签名或篡改一律拒绝）；执行期脚本与 `.env` 改写入 `/run/khc-agent/exec/<uuid>`（`0700 root:root`），结果仅从子进程 `stdout` `KHC_RESULT=` 读取，彻底废除在降权用户目录内读写 `.result.json` 与暂存脚本。
  - **文档同步**：同步更新 `AGENTS.md` §6、`docs/design-v3.md`、`docs/hosted-apps.md`、`docs/security-boundaries.md`。
- **验收标准**：设置页仅展示内置只读清单与凭据配置；篡改任意脚本字符或缺少 Ed25519 签名时 Agent 直接拒绝执行；降权用户在自身目录放置任意软链无法篡改外部文件属主或读取 `root` JSON。
- **必测项**：签名篡改拒绝单测、软链提权回归单测、`manifest-uninstall-test.sh`、`verify-app-manifests.mjs`、`./scripts/verify.sh` 全绿；全局设置应用目录浅/深/390 截图。
- **发版类型与 bump**：类型 P + A + U；**面板 minor bump** + **Agent minor bump** + `CHANGELOG.md`（合并部署面板后再升级节点 Agent）。

### B4：控制面、前端与脚本无损瘦身（纯内部重构）

- **改动范围**：
  - **前端减重**：用 ~60 行标准 `useQuery`（`refetchInterval: 10_000`、`refetchIntervalInBackground: false`、60 次上限）替换 940 行 `SnapshotLoop` `BroadcastChannel` 选主协议（`apps/web/src/data/snapshot.ts`）；精简 `registry/actions.ts` 中 8 个零运行时读取的元数据字段，删除 `registry/routes.ts` 死导出与 `HubSectionPlaceholder.tsx`；提取 `pollNodeTask` 合并 8 处重复任务轮询与重复 `fetchTask`；移除未使用的 `tailwindcss` / `@tailwindcss/vite` 依赖，将 `apps/registry.ts` 改为路由按需懒加载；提取测试公共 `renderApp` 脚手架。
  - **控制面与脚本清理**：移除无人调用的旧单 Zone `/cf-dns` 兼容接口及 `cf_dns_accounts` 内层重复加密；将 `/nodes/:id/mode` 合并复用 `overview` 派生，为 `revisions` 与 `audit` 写入补保留上限裁剪；归档一次性脚本 `scripts/p0-verify-20261107.py`，合并前后端重复 `diffManifest` 与脚本间重复签名校验函数，修复 `scripts/hash-password.mjs` 交互回显与 `verify-agent-release.mjs` `tar --` 参数分隔，对齐 `ci.yml` 与 `verify.sh`（补跑 `docs-lint --strict`）。
- **验收标准**：全站交互、四态与样式零回归，首屏 `/login` JS 包体积显著下降，CI 与本地 `verify.sh` 检查项完全一致。
- **必测项**：`./scripts/verify.sh` 全绿 + 构建产物分包对比 + 关键页浅/深/390 走查。
- **发版类型与 bump**：类型 P + U；**面板 patch bump** + `CHANGELOG.md`。

---

## 5. 待拍板项

| # | 事项 | 选项与推荐 |
|---|---|---|
| **P-1** | 存量 D1 `app_manifests` 表处置 | **A（推荐）**：B3 起代码不再读写 `app_manifests` 表、只读仓库内置签名清单，但数据库暂保留空表不发 `DROP TABLE` 迁移（零回滚破坏风险）；B：B3 同步新增迁移 `DROP TABLE app_manifests` |
| **P-2** | WireGuard 自由文本 `postUp / postDown` 收敛 | **A（推荐）**：全面禁用自由文本 `postUp`/`postDown`（NAT、转发与 Peer 隔离统一由既有结构化字段生成受控规则；若存量配置含非空值，apply 前提示清空并切到结构化开关）；B：对 D1 存量未改动的旧 `postUp` 兼容放行，仅禁止新增或修改 |
| **P-3** | 登录页 TOTP 输入交互 | **A（推荐）**：登录卡固定展示「口令 + 动态验证码（未启用可留空）」单步提交（零额外请求，且不向外部暴露是否已启用 TOTP）；B：先提交口令、若已启用再展开验证码第二步 |
