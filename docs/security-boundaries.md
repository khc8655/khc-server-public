# 安全与边界说明（security-boundaries）

> 状态：现行 ｜ 最后核验：2026-12-23 ｜ 关联：`agent/khc-agent.service`、`apps/api/src/lib/rate-limit.ts`、`apps/api/src/lib/agent-commands.ts`
> 范围：回答"装了这个 Agent / 这个 Worker 之后，它们到底被授权做什么、不能做什么"；面向安全审计与边界自查

## 1. 控制面（Worker + 面板）

- **会话与两步验证**：登录成功发签名 Cookie `khc_sess`（有效期 8h，`SESSION_TTL_SEC`）；所有 `/api/v1` 路由（除白名单外）默认要求会话，响应统一带 `Cache-Control: private, no-store` 与 `X-Content-Type-Options: nosniff`。启用 TOTP 后登录需在单步表单追加 6 位验证码（记录 `auth.totp_last_step` 防止时间步重放），顶栏用户菜单提供 TOTP 绑定/关闭与「退出全部设备」；启用/禁用 TOTP 或全部登出递增 `auth.session_epoch`，登出、`logout-all` 与 401 会话过期时前端立即取消在途查询并清空内存与持久化缓存（前端 `localStorage` 仅采用严格白名单持久化非敏感投影且缺少已认证会话时禁止落盘，排除 `/settings`、`/ssh-keys`、`/certs`、`/tunnels`、`apps` 原始配置与运维日志）。通用设置接口拒绝修改 `auth.*` 前缀键（`403 forbidden_setting_key`）。常规 `/api/v1/*` 请求按 ADR-0022 绑定 D1 读副本会话与 `khc_d1bm` 书签，但 `/api/v1/auth/*` 与 `/bootstrap/*` 强制跳过副本会话直连主库（保证 TOTP 防重放、`session_epoch`、登录限流与一次性票据/nonce 强一致）；登出与「退出全部设备」同步清除 `khc_d1bm`。
- **登录限流与响应头**：面向单管理员 + 国内第三方 CDN 共享回源 IP 拓扑，登录采用**分入口失败计数限流**（仅依据 Worker 真实请求 URL host 分流，不采信客户端可伪造的 `Origin` / `X-Forwarded-Host`；正常登录不耗配额）：第三方 CDN / 面板入口外层全局失败阈值 50 次 / 300s 触发 429；直连 `*.workers.dev` 按 `CF-Connecting-IP`（IPv6 归约到 `/64` 前缀）独立计数，阈值 10 次 / 300s。仅当已启用 TOTP 且外层锁触发时，携带 `totp` 的登录请求**先校验 TOTP 再校验口令**：TOTP 失败仅计入按 IP 的专用桶（5 次 / 300s，不再设可被打满的全局 TOTP 桶）；口令错误仅计入已锁定的外层桶（未开 TOTP 时禁止绕过）。主路径为 D1 单语句原子 upsert，异常时退化为有界内存 Map。静态页面启用严格 CSP（`default-src 'self'; script-src 'self'; frame-ancestors 'none'`）与 `Referrer-Policy: no-referrer`，生产构建关闭 sourcemap。`Server-Timing` 分段计时头仅对**已通过管理员会话鉴权**且显式携带 `X-KHC-Debug-Timing: 1` 的请求返回（只含 `n=` 计数与 `fetch`/`tcp`/`geoip` 等安全 token，绝不含节点主机/IP/路径/凭据），未鉴权与常规请求默认不返回；超过 1500ms 慢请求日志自动脱敏 `/api/v1/bootstrap/<ticket>` 路径。
- **D1 密文上下文绑定**：`apps/api/src/lib/crypto.ts` 对新写入敏感列采用 `enc:v3:<keyId>:`（HKDF-SHA256 派生密钥 + AES-GCM `additionalData` 绑定 `table.column|rowId`），防止跨表/跨列/跨行密文互换；兼容解密存量 `v2`/无前缀密文，拒绝未加密明文回退。
- **Worker→Agent 传输与防 SSRF**：域名走原生 `fetch`（强制 `redirect: 'manual'` 拒绝 3xx、流式限制响应体 2 MiB 上限），裸 IP 走 `cloudflare:sockets` TCP 通道（拒绝头/路径含 CRLF/NUL 与冲突 `Content-Length`）；生产环境拒绝把节点入口指向回环、私网或云元数据地址（`400 forbidden_endpoint`）。Manifest v2 控制面 Hook URL 变量强制 URL 编码并拦截路径穿越；`/bootstrap/tls` 先按源 IP 限流、验签并经 D1 原子登记 nonce。**接入方案口径**为三种并列方案、节点选定其一、无跨方案回退——
  - **方案 A：https + 域名 + 公网可信证书直连**（域名/IP 证书，平台强制校验证书）。Agent 支持直接 TLS 监听（`--tls-cert` / `--tls-key`，主端口复用，SIGHUP 热重载）；Worker 侧拒绝明文通道下发证书私钥/DNS 凭据（`secure-channel.ts`，400 `insecure_channel_secret`，development 豁免）。
  - **方案 B：Cloudflare Tunnel**（cloudflared 常驻出站、Agent 绑 `127.0.0.1:<originPort>` 明文 HTTP，Cloudflare Tunnel Public Hostname 源站服务须配置为 `HTTP` 而非 `HTTPS`，外网 TLS 由 Cloudflare 托管），适用于无入站端口或备案/端口受限节点，**不是 A 失败后的兜底**。
  - **方案 C：https + 域名 + 自签证书**：Worker 直连自签在平台侧不可行（无跳过校验/自定义 CA 开关），只能把自签放在 Tunnel 源站段（`caPool` / `originServerName`）或 Workers VPC 私有服务段。
  引导见 `docs/runbook/node-onboarding.md` §4.1。**已按 ADR-0012 落地：三种并列方案、节点选定其一、无跨方案回退；同方案内 fetch / TCP 双通道保留**（`orderedRoutes()` 只返回选定方案单一目标，删跨路由重试与 `onRouteSuccess` 自动回写）；权威口径见 `docs/design-v3.md` §1.1 与 `docs/engineering/adr/ADR-0012-connection-scheme-selection.md`。未配证书的明文 HTTP 仅有 HMAC 防请求篡改，**无传输机密性**（凭据、WireGuard 私钥会过公网），仅限可信网络临时使用。
- **审计**：节点/配置/动作全部落 `audit` 表（actor/node/app/action/detail）。

## 2. Agent 沙箱（systemd unit 逐项）

**定位（A-7）**：沙箱是**防误写**层——保证 Agent/适配器自身的写入只落在 §3 白名单目录，误操作（bug、路径拼接错误、适配器越界写）被只读挂载拦截。**它不构成对越权代码的边界**：Agent 以 root 运行，沙箱内进程仍可经 D-Bus 调 systemd（创建/启停 unit）、`systemd-run`（沙箱外以 root 执行，F-L2 即依赖此路径）、remount 等方式写出白名单——`ReadWritePaths` 是目录级权限，无法按文件名前缀过滤，`NoNewPrivileges` 也只挡提权不挡既有 root 权能。真正的边界是：**代码级白名单**（host-ops 只管理 `khc-` 前缀的 cron 文件与 `*.service` 受保护名单外的服务，见 §9；port-forward 只写 `khc-forward-*.service`）+ 发布包信任链（§5）+ 写操作鉴权（§4）；审计与回滚（design-v3 §2.2）提供事后可追溯。评估过把 unit 目录收窄到 `khc-*` 前缀：不可行（`ReadWritePaths` 无前缀过滤，unit 必须位于标准 unit 目录才能被 `systemctl enable` 加载；改专属子目录需 `systemctl link` 非小改），按"小且可测"门槛不做。

`agent/khc-agent.service` 由 install.sh 渲染，当前边界（P0-1 修复后实机复验）：

| 指令 | 值 | 含义 |
|---|---|---|
| `NoNewPrivileges` | true | 进程及其子进程不能提权 |
| `ProtectSystem` | full | `/usr`、`/boot`、`/etc` 只读（`/etc` 下白名单例外见 §3） |
| `ProtectHome` | **read-only** | 家目录可读不可写——host-ops `keys.*` 需要读 authorized_keys；Agent 以 root 运行本可读全盘，read-only 不构成额外暴露。**写权限只对被授权用户的 `.ssh` 开放**（`ReadWritePaths=-/root/.ssh`，hub self 默认用户 root；其他用户需安装时授权） |
| `PrivateTmp` | true | 私有 /tmp、/var/tmp，不与主机互通 |
| `ReadWritePaths` | 见 §3 | 写权限白名单，前缀 `-` 表示路径不存在时忽略 |

修复方式说明：此前 `ProtectHome=true`（家目录完全不可见）导致 `keys.*` 恒失败；改为 `read-only` + 最小 `ReadWritePaths` 放通，`systemd-analyze security` 暴露面评分未上升（report §7 P0-1）。

## 3. 写盘白名单

Agent 可写路径 = unit 的 `ReadWritePaths` 全集（system 模式默认值；user 模式在 `$HOME/.config` / `$HOME/.local/share` 下，见 `agent/install.sh`）：

| 路径 | 用途 |
|---|---|
| `/etc/wireguard` | WG 接口与 peer 配置（unit 中带 `-` 可选前缀：目录被误删时 Agent 仍能启动，WireGuard 适配器以 `wireguard_dir_missing` 降级上报；目录仍由 install.sh 创建） |
| `/etc/khc`（apps etc） | 各适配器管理的应用配置 |
| `/etc/khc-agent`（config dir） | token、runtime state |
| systemd unit dir | port-forward `khc-forward-*.service`、host-ops `khc-fw.service`（防火墙持久化 oneshot）——**目录内其余 unit 代码级白名单不写**（`ReadWritePaths` 无法按前缀收窄，见 §2 定位） |
| `/etc/caddy`（Caddy 父目录）/ `/etc/caddy/khc.d` / `/etc/caddy/Caddyfile` | 反代站点片段装配 |
| `/opt/khc`（apps opt） | 应用安装产物 |
| `/var/lib/khc-agent`（data dir） | Agent 数据、host-ops 脚本 |
| `/root/.ssh`（授权用户家目录） | hub self `keys.*` 管理 authorized_keys |
| `/etc/cron.d` | host-ops `cron.*` 管理的 `khc-*` 条目（只写 `khc-` 前缀白名单文件，条目名/内容强校验） |

白名单之外的家目录只读、`/usr`/`/boot` 只读；其余路径写操作被沙箱拦截。此外，`Kernel._safe_path` 在写盘前强制校验目标非符号链接且 `os.path.realpath` 落在受管目录前缀白名单内（不含 `/etc/cron.d`），`chown` 均使用 `follow_symlinks=False` 防止符号链接逃逸；`StateStore` 与 `Task.to_record` 落盘前剥离 `keyPem`/`privateKey`/`presharedKey` 并脱敏 `kind="secret"` 卡片；`Ctx.download` 仅允许 `https://` 且禁止重定向到非 HTTPS 协议。Caddy 静态站 `root` 限制在 `/var/www/`（含 `realpath` 防逃逸），日志 `log.path` 限制在 `/var/log/caddy/`。

### 3.1 旧机器升级时的白名单补齐（F-L2/F-L3）

远程升级不重装 unit：升级流程会在重启前 ① 补建新版所需的全部白名单目录（与 install.sh §2 / `Paths.ensure_dirs` 同一集合，`/etc/wireguard` 保持 0700；沙箱内 EROFS 时经 `systemd-run` 临时 unit 在沙箱外以 root 补建）；② 对比包内新模板，把旧 unit 缺失的 `ReadWritePaths` 条目**只增不减**地追加（如 0.1.4 时代 unit 缺的 `/etc/cron.d`、`/root/.ssh`）并 `daemon-reload`。占位符无法解析的条目宁可不加；补齐失败不阻断升级（回滚兜底机制不变）。

## 4. 命令与传输防泄露

- **HMAC 签名**：每个节点一个随机 token（Agent 本地 `0600` 明文保存；D1 只存 AES-GCM 密文，`MASTER_ENC_KEY` 加密）。请求头 `X-Khc-Ts` / `X-Khc-Nonce` / `X-Khc-Sig = HMAC-SHA256(token, method|path|ts|nonce|sha256(body))`；Agent 校验 ±60s 时间窗 + nonce 120s 防重放。实测伪造/缺失签名对全部鉴权端点 401（F1/F2）。
- **token 不进命令文本**（#31）：面板生成的 install-command 用 `read -rs </dev/tty` 从终端读 token（不回显、不进 history、`unset HISTFILE`），落盘用 `install -m 0600`；升级命令不含 token。
- **本地生成的 token 仅显示一次**（install.sh 尾部提示，umask 077 生成）。
- **日志零泄露**：错误响应与日志不回显凭据；实测 F4 对 agent 日志、audit、state.json 的 grep 未发现 token/私钥。

### 4.1 Agent 并发上限与过载行为（PP-E-03，设计性保护）

- Agent 的 `ThreadingHTTPServer` 固定 `max_workers=64`，全响应强制 `Connection: close`（防止空闲 keep-alive 占满工作槽或未读请求体串流），TLS 强制 `TLSv1.2+`：**accept 后、TLS 握手前**抢全局槽位，抢不到直接关闭 TCP，不写 HTTP 响应。`X-Khc-Sig` 校验严格 64 位小写 hex（防非 ASCII 异常）；`X-Khc-Self-Check` 版本豁免仅限回环来源（`127.0.0.1` / `::1`）。`uninstall.sh` 按 PID 文件停止进程，不使用 `pkill -f`。
- 该上限同样约束 `/health`（没有独立小池），因此在 50 空 TCP + 50 慢 TLS 洪水期间，探活可能被拒（实测 20 次中 8 次 RST/SSL EOF）；洪水断开后自动恢复（10/10 成功）。
- 这是有意的资源保护：宁可拒绝新连接，也不让慢握手/端口扫描拖垮已有请求与 accept 循环。面板侧由 30s 冷却与快照兜底，不视为节点故障。

## 5. 发布包信任链（#32）

- Agent 安装/升级包必须命中 **Ed25519 签名清单**（`docs/engineering/release.md` §4 的发布清单机制）：命令里 `sha256sum -c` 先校验，升级链路再查清单——自建/未登记包被 `release_not_in_manifest` 拒绝（实测 A4，按设计工作）。
- Agent 升级只允许**拉取式**（Agent 侧从发布地址下载），控制面不推送 Agent 自身的代码。
- Peer 运维静态脚本（`khc-host` ≥ `1.10.0`）升级由 CI 离线 `AGENT_RELEASE_SIGN_KEY` 签发 `/agent/khc-host-signatures.json`（`kind: "khc-host-script-v1"`）；Peer 通过 `--peer self.upgrade` 以内置同源 Ed25519 公钥独立验签、防降级、限制 `2 MiB` 流式解压，并在同目录完成 `py_compile` + `--peer version` 自检与 `.bak` 原子替换回滚护栏，只替换 `/usr/local/sbin/khc-host`（Hub 失陷仍无法伪造或破坏 WG/SSH）。
- 应用清单信任链（B3）：应用定义只读来自仓库 `apps/manifests/`（仅 `schema=2`，不再提供控制面在线增删改或 v1 兼容），CI 用 `AGENT_RELEASE_SIGN_KEY` 对规范化载荷（`kind: "khc-app-manifest-v1"`，覆盖 `id`/`version`/`mode`/`user`/各脚本 `sha256`/`unitsSha256`/`writesSha256`）签发 Ed25519 签名并打包为 `/agent/app-manifests-signatures.json`。Worker 转发安装/升级/卸载时注入 `manifestSignature`（`production` 缺签名/篡改直接拒绝），Agent 侧 `release_verify.verify_app_manifest_signature` 使用同一内置公钥强制 fail-closed 验签（未签名或篡改报 400 `manifest_signature_missing` / `manifest_signature_invalid` / `manifest_signature_mismatch`）后才允许建号或落盘执行；运行身份仍记录 `audit`，内置下载源均固定版本并强制 `sha256sum -c`。

## 6. 防火墙安全网

- **只管理 `table inet khc_fw`**，不碰系统其余 nftables 规则。
- **锁定保护**（P1-B 修复后）：`deny` 规则按「协议 + 端口」两维判定——tcp 保护 SSH 端口 + Agent 实际监听端口（`/proc` 实测 Agent 进程 LISTEN socket，不依赖配置登记）；udp 保护 WG 端口。命中即 `E_LOCKOUT` 拒绝，规则不生效；协议不匹配（如 `deny udp/22`）不误拦。
- **60 秒确认 + 自动回滚**：`fw.apply` 用 `systemd-run --on-active=60` 预约回滚；`fw.confirm` 才持久化。实测不确认约 70s 自动回滚、SSH 会话不受影响。`systemd-run` 不可用时 `E_UNSUPPORTED` 保护性失败（规则未被修改）。
- **白名单收口与安全操作动作**：支持 `mode: allowlist`（`table inet khc_fw` `policy drop`，仅放行回环、自动保留的 WG 内网 SSH / Agent / 面板受管应用端口及用户白名单规则）；仅 Hub 节点可开启可选 `closePublicSsh`（须 L3 二次确认，仍自动保留 WG 内网 SSH、Agent、回环与受管应用端口，并受 60 秒自动回滚保护）；Hub 内核支持 `nf_tables` 但缺少 `nft` 二进制时，仅 Hub 节点可触发受控 `install_nftables`（`khc.pkg.ensure_packages(["nftables"])`）。

### 6.1 主机 iptables 自动放行边界（批次 S 方案 B，Agent 0.1.11）

背景：OCI 类主机 iptables INPUT 链尾有 `REJECT`，`khc_fw`（nft 早链）的 accept 非最终裁决（实测见 `docs/verification/2026-11-03/report.md` §16/§17），WG/端口转发的监听端口必须直接在主机 iptables 放行。边界：

- **opt-in**：仅适配器 `port_claims` 声明 `release: true` 的端口参与（当前：wireguard 的 `udp/listenPort`、port-forward 各转发的 `listenPort`）；caddy 不参与。
- **条件触发**：仅当 INPUT 链存在 REJECT/DROP 规则或 policy DROP 时才插入；默认 ACCEPT 的主机不插。
- **只增 accept**：结构上不可能产生 DROP/REJECT，SSH/Agent 端口不可能被自动规则误伤（锁定保护不被绕过）。
- **只删自身**：规则带 `-m comment --comment "khc-auto:<app>"` 标记；关闭/回滚/卸载时只删带本系统注释的精确规则，绝不触碰用户手工规则。
- **失败降级**：iptables 不可用/非 root 时 apply 不失败，以 `hostFw.degraded` + warnings 上报。
- **查看来源**：面板「防火墙」卡片「系统自动放行（主机 iptables）」区块，或 `khc-host fw.show` 的 `autoRules` 字段。

## 7. 密钥与凭据归属

| 密钥 | 存放 | 边界 |
|---|---|---|
| 节点 token | Agent 本地 `0600`；D1 侧 AES-GCM 密文 | 明文只在机器与面板一次性展示 |
| WG 接口私钥 | Agent keystore / conf（`/etc/wireguard`，0600） | **不出 Agent**（P1-A 取舍：apply 响应不回传私钥，因此 D1 不回存 peer 公钥） |
| WG 客户端私钥 | 只在客户端配置文本里，由使用方自持 | 服务端 conf 不含 peer 私钥 |
| 证书私钥 | D1 AES-GCM 密文（ADR-0006），部署到节点后由 Agent 管理 | 签发走 acme.sh DNS-01 |
| DNS 凭据 | `settings` 表（0002） | 面板「设置」管理 |
| `MASTER_ENC_KEY` | Worker secret | 所有 AES-GCM 的主密钥；丢失则加密数据不可恢复 |

### 7.1 密钥引用与命名空间隔离（安全批次 B，2026-11-06）

配置/参数中的密钥引用（`$cert` / `$dnsCred`）由 Worker 在 apply 前展开：

- **`$cert:<id>`**：引用全局证书库（`certificates` 表），展开为 `{ domains, certPem, keyPem }`；证书私钥经 `MASTER_ENC_KEY` 加密存储。
- **`$dnsCred:<key>`**：引用 `settings` 表的加密凭据，展开为解密后的凭据对象（如 `{ apiToken: "..." }`）。
  - **命名空间隔离（批次 B）**：`$dnsCred` 引用必须以 `dns.` 前缀开头（如 `dns.cloudflare`、`dns.alidns`），拒绝引用其他 settings 键（如内部配置、其他凭据），防止凭据泄露到非预期适配器。违反时返回 400 `badRequest`。
- **安全通道检查（P1）**：Worker 检测配置含 `$cert` / `$dnsCred` 引用且节点的任一候选通道（`endpoint` / `tunnel_endpoint`）为明文 `http://` 时，拒绝 apply 并返回 400 `insecure_channel_secret`（提示升级为 TLS 直连或隧道）。`ENVIRONMENT=development` 豁免，方便本地调试。

实现：`apps/api/src/lib/secret-refs.ts`（引用解析与命名空间校验）、`apps/api/src/lib/secure-channel.ts`（安全通道检查）。测试覆盖：命名空间隔离 7 项、安全通道 16 项。

## 8. 清单执行器：参数注入防护、执行隔离与安装记录

仓库内置并已签名的应用清单由 `agent/khc/app_manifests.py` 执行（必须先通过 `release_verify.py` 的 `khc-app-manifest-v1` Ed25519 验签）。

### 8.1 参数校验与执行目录隔离

- 参数只经 `KHC_PARAM_<KEY>` 环境变量传入，不拼接命令行；执行期脚本与 `.env` 环境文件统一创建在受控隔离目录 `/run/khc-agent/exec/<uuid>`（父目录 `0711`、临时目录与文件 `root:root`，`root` 模式 `0700`、`create` 模式脚本可读可执行且降权用户不可写），执行结束 `finally` 立即清理；彻底废除 `.result.json` 跨用户文件回传，仅从子进程 `stdout` `KHC_RESULT=` 行解析结果卡片。
- `AppManifestExecutor._ensure_app_home` 的家目录创建父路径强制 `0755 root:root`，叶目录拒绝符号链接/越界 `realpath` 且仅在新建或校验通过后 `chown(..., follow_symlinks=False)`；Agent 侧是权威校验：拒绝非 `schema=2` 与 `recipe_*` 旧动作，校验未声明参数、类型、整数范围、枚举选项、`maxLength`、`pattern`（整值匹配）、控制字符与 `~/` 相对 `writes`。

### 8.2 安装记录里的参数值

- 记录在 Agent 数据目录（`<data>/app-manifests/<id>--<instance>.json`，目录 0700、文件 0600、属主 root），应用用户不可写。
- 记录含 `values`（本次生效的参数值，**包括 secret 与 derive 参数**），供升级与卸载沿用。secret 值本来就由安装脚本写进应用自己的配置，记录不新增暴露面。
- `values` 不外泄：`read_installed_manifests` 是字段白名单、不拷贝它；`status()`、`/state`、`manifest_installed`、任务日志、错误详情与 `KHC_RESULT` 都不含参数值。日志与错误详情按**合并后**的值遮罩 secret（包括只存在于记录里的）；`KHC_RESULT=` 行会在进入流式任务日志及失败 `stdout`/`stderr` 详情前剥离，脚本自动生成的密钥/令牌只通过授权结果卡片 `result.cards` 返回（`kind: secret` 由面板掩码显示）。
- 卸载即删记录；旧记录（0.8.0 写的）没有 `values`，缺参数时按 `param_invalid` 拒绝，不用空串顶替（卸载脚本常用参数拼路径）。

## 9. 自查命令集（对应实测 F1–F4）

```bash
# 1) 沙箱边界（机器上）
systemctl cat khc-agent | grep -E 'ProtectHome|ProtectSystem|ReadWritePaths|NoNewPrivileges'
sudo systemd-analyze security khc-agent

# 2) 防火墙保护行与回滚定时器（__fixed_* 等锁定规则 ID 只在 fw.show JSON 里）
sudo /var/lib/khc-agent/host-ops/khc-host fw.show | python3 -m json.tool | grep -E '__fixed_|__ssh_|__wg_'
sudo nft list table inet khc_fw
sudo systemctl list-timers 'khc-fw-*'

# 3) token/私钥零泄露（机器上 + D1 导出）
sudo grep -rE '<token前缀>' /var/lib/khc-agent/ /etc/khc-agent/ || echo clean
#   面板侧：audit 表与错误响应不应含凭据（抽查最近的 error 响应）

# 4) 签名边界（从外部对 Agent 端点）
curl -s http://<ip>:<port>/state           # 无签名 → 401（/health 除外）
curl -s http://<ip>:<port>/health          # 唯一无鉴权端点，只回 ok+version
```

## 9. 系统包代装白名单（feat/server-capabilities）

- Agent 安装脚本只代装**白名单内**的系统包：`wireguard-tools` / `caddy` / `socat`（`agent/install.sh` `pkg_allowed`，用户拍板"仅这三个，不接受任意包名"）；`--with` 收到白名单外包名直接失败。
- 代装仅发生在 **install.sh 安装/重跑时**（`--with-caddy` / `--with-wireguard` / `--with-socat` / `--with PKG`），已装则跳过，幂等；适配 apt-get/dnf/yum/apk。
- 运行期适配器不执行任意包安装：缺包时 `install()` 报错提示（或经 install.sh 白名单代装路径），`port_forward` 等对 socat 的提示只引导用户，不越权执行。

## 10. Cloudflare DNS Token（feat/server-capabilities）

- **最小权限**：仅 **单 Zone 的 `Zone → DNS → Edit` + `Zone → Zone → Read`**（`apps/api/src/lib/cf-dns.ts` 校验并提示）；**不需要 record tags 权限**——面板用 comment（`khc-server managed`）标记托管记录，不用 tags（F-L1：带 tags 的创建请求会被最小权限 Token 的 CF 账号拒绝）。绝不允许 Account 级 Token。
- **存储**：Token 经 `MASTER_ENC_KEY` AES-GCM 加密存 `settings` 表（key `cf_dns`），**只写不回读**，面板不回显明文（同节点 token 处理惯例）；audit 只记动作与 zone 名，不记凭据。
- **作用面**：面板只创建/删除**自己代建的** A/AAAA 记录（D1 登记 `cf_dns_node_<nodeId>`，联动删除按登记的 recordId 执行，不依赖 comment/tags），不碰用户手建记录；未配置/未启用时所有代建端点返回 `cf_dns_disabled`，节点创建不受影响。用法与失败处理见 `docs/cf-dns.md`。

## 11. 删除节点/Peer 时的服务清理（feat/server-capabilities）

- 删除确认框默认勾选「同时清理本机服务」，经主机运维通道下发 khc-host `cleanup`：停用 `wg-quick@wg0` 删 `wg0.conf`、清空 `/etc/caddy/khc.d` 并 reload、停删全部 `khc-forward-*.service`、停删已确认的防火墙产物（`khc-fw.service`、nft `table inet khc_fw`、fw 规则/状态文件——默认 `/etc/khc-host/` 与 Agent 数据目录 `fw-state/` 两处布局都清）、清 `/opt/khc` 与 `/etc/khc`。**khc-agent 自身不在清理范围**（Agent 卸载仍必须由人在机器上跑 `uninstall.sh`，控制面不能远程卸载 Agent）。
- cleanup 幂等、逐项回读校验；**有残留即阻止删除**并列出清单，可取消勾选改为仅删除面板记录（此时本机服务原样保留）。`/opt/khc`、`/etc/khc` 若是 Agent 沙箱 `ReadWritePaths` bind mount（挂载点不可 rmdir），只清空内容、目录保留并记入 `skipped` 清单（明确上报原因，不算残留、不阻断删除）。

## 12. Peer 网络策略（U3，2026-11-16）

- **默认拒绝，服务端强制执行**：新 Peer 默认 `reach=hub`（只与 Hub 通），Peer 之间默认互不可达。
  由适配器渲染 `wg0→wg0` 的独立链 `KHC_WG`（先按 Peer 对双向放行，再默认 DROP），
  **插到 FORWARD 第 1 位**——节点上常有更早的 `-j REJECT`，追加的 ACCEPT 会成为死规则。
  不只依赖客户端 `AllowedIPs`：客户端配置用户随时能改，只靠它等于没有策略。
- **存量不降级**：配置里没有 `reach`/`egress` 字段的 Peer 一律按 `reach=all`、`egress=internal` 解释，
  且此时**完全不接管**转发（PostUp/PostDown 与升级前一字不差）。升级不得掐断任何既有连通性。
  真机核对见 `docs/verification/2026-11-16/ui-polish-u3-peer-isolation.md`。
- **指定互通必须双向点名**：只有双方都把对方列进 `reachPeers` 才放行。单向放行会造成
  「用户以为隔离了、实际能被对端连进来」的安全假象。
- **自由文本 `postUp` / `postDown` 已禁用（P-2=A）**：服务端禁止提交非空自定义 `interface.postUp`/`postDown`，统一由适配器根据结构化转发与 Peer 隔离策略生成，消除 `wg-quick` 以 root 执行任意命令的风险；客户端 `AllowedIPs` 与一键脚本模板强制校验 CIDR 并防 heredoc 注入，`egress=all` 仅接受 IP 形式的 `publicEndpoint`（IPv4 `/32`、IPv6 `ip -6 /128`）。
- **「全部流量走 Hub」（`egress=all`）是高风险选项**：
  - **这台 VM 的公网 SSH 断开后无法重连**（实测确认，不是「可能」）：入包走物理网卡、
    回包按默认路由从隧道出去，源地址变成隧道地址，对端无法匹配连接，**新连接建不起来**。
    真机实测表明**已建立的会话不会立刻被踢**（能继续执行命令），但一旦断开就回不来 ——
    所以告警要说的是「断了回不去」，而不是「立刻掉线」。见
    `docs/verification/2026-11-16/ui-polish-u3-egress-all.md` §3.2。
  - **必须先写 Hub endpoint 的 `/32` 直连路由，再装默认路由**。顺序反了会自环，
    连隧道本身都失效（同上 §1.4）。
  - UI 必须二次确认且**要求勾选**才能继续；取消时退回 `internal`，不留危险配置。
  - 回滚依赖 Peer 侧定时器，**必须在加载路由之前布防**，布防失败要中止操作。
    Hub 侧撤销只能保证配置一致，救不回已失联的路由表。
    已在真实 Ubuntu + systemd 上用 `systemd-run --on-active` 验证通过（同上 §2）。

## 13. 控制面步骤与应用凭据（manifest v2）

- **凭据存储与权限隔离**：`PUT /api/v1/settings/app.<manifestId>.<name>` 强制按 `{ value, allowHosts }` 校验并经 `MASTER_ENC_KEY` AES-GCM 加密落库，审计仅记键名；新增 `GET /api/v1/app-manifests/:id/secrets` 只返回 `{ configured, allowHosts, updatedAt }`，绝不回显 `value`。
- **主机白名单（`allowHosts`）**：控制面执行 `hooks` 前提取全部引用的 `{{secret.*}}`，仅当 hook 目标主机（小写、去尾点）精确命中该凭据的 `allowHosts` 时才渲染并发送；越界时返回 403 `secret_host_not_allowed` 且不发出请求。
- **出站约束与零回显**：hook 仅允许 `https://`，`redirect: 'manual'` 拒绝 3xx，10s 超时、响应体流式上限 64KB 且不重试；无论成功失败均写 `app.hook` 审计（含 `status`/`durationMs`/`outcome`），`expectStatus` 失败只提取第三方响应体中的 `error` 字符串前 200 字符，不回显 URL 查询串、请求头/体或原始响应体；审计与日志均不含任何凭据或提取值；同一 Worker 实例内 10 分钟去重；跨实例重试仍可能重复执行。
- **明文控制通道限制**：hook 声明 `extract` 时，在执行之前即拒绝明文通道——生产环境下节点任一候选入口为 `http://` 即返回 400 `insecure_channel_secret`，不会先调用第三方再因提取值无法安全下发而失败。
