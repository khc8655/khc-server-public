# 主机运维（Hub 本机 + Peer 按需 SSH）设计

> 状态：现行 ｜ 最后核验：2027-01-02 ｜ 关联：ADR-0007、docs/host-ops-async.md、docs/host-ops-e2e.md
> 范围：主机运维写操作与 Peer 按需 SSH
> 本文是“主机运维写操作 + Peer 运维”的**唯一权威来源**。只读的 Hub VM 运维卡片（`agent/khc/ops.py`、UI 变更单 #007）已实现，不在此重复。

## 0. 三句话

1. Peer 上**不装守护进程**：需要时在界面点一下，Hub Agent 经 WireGuard 发起一次 SSH，拿回结构化 JSON，用完即断。
2. Peer 上只有两样东西：**一把受限公钥**（`command=` 锁死）+ **一个不运行的静态脚本** `/usr/local/sbin/khc-host`。Hub 被攻破时，攻击者拿不到交互式 shell、只能执行白名单动词（脚本升级也必须携带离线发布的 Ed25519 签名，Hub 无法伪造或降级）——白名单动词本身的边界见 §0.1。
3. 全部落在一个适配器 `host-ops` + 一个页面里，**不改冻结核心**（api / contracts / migrations / agent/khc）。

### 0.1 安全边界如实说明（D-5/T4.6，2026-11-03 主人拍板"先只改文档"）

- **如实口径**：Hub 失陷 + host-ops 凭据（Hub 侧 SSH 私钥 + Agent 通道）→ 攻击者可在已接入的 Peer 上执行白名单动词（`fw.apply` / `keys.add` / `cron.set` 等）。**拿不到交互式 shell**（`restrict,command=` 锁死、`from=` 限源、写动作全审计、脚本不可被 Hub 远程覆盖），**但白名单动词本身可被滥用**：
  - `keys.add` 可注入任意公钥 → 攻击者带外直接 SSH 登录该 Peer（等价拿到完整 shell）；
  - `cron.set` 可写任意 crontab 行 → 带外升级为任意命令执行；
  - `fw.apply` 可改动 Peer 防火墙（`E_LOCKOUT` 护栏与 60s 回滚只防误锁死，拦不住故意放行）。
- **本设计的真实价值**：无守护进程、无交互式 shell、动作全审计、脚本与公钥不可被 Hub 远程覆盖——攻击成本与留痕显著高于 B1（免安装 SSH = 完整 shell）；**不是**把"Hub 失陷"降为无害。
- **Peer 本地强制边界**：Peer 的 `authorized_keys` 与 sudoers 锁死为 `sudo -n /usr/local/sbin/khc-host --peer`，`khc-host` 脚本收到 `--peer` 后在 Peer 本地强制只放行只读动词与 `PEER_SAFE_WRITE_VERBS`（`svc.restart`、`tune.*`、`keys.add`、`keys.remove`、`ssh.set-auth`），直接拒绝 `cron.set`、`fw.*`、`svc.start/stop`、`pkg.check/add-repo/upgrade`、`vendor.disable/enable/uninstall`、`svc.disable/enable`、`svc.reset-failed`、`cleanup` 与内部动词 `__fw_rollback`（返回 `E_PEER_FORBIDDEN`）。Hub `self` 统一通过子进程执行本地脚本（不共享进程内可变全局）。
- **Peer 放行 `keys.add` / `keys.remove` 是主人 2026-11-30 接受的风险**：`keys.add` 等价于可注入公钥拿到该 Peer 的 shell。取舍是体验优先，不按「Hub 被攻破」设计；配套做法是有面板后 Hub 自身的公网 SSH 关闭或按需开启，缩小 Hub 失陷面。
- 原「`keys.add` / `cron.set` 收窄为仅 `target=self`，或 Peer 侧本地 opt-in 开关文件」待办**撤销**（2026-11-30），不再实施。

## 1. 背景与需求

主人的使用方式：一个月打开面板约 10 次，主机出问题时“点一下、看一看”。需求：

| # | 需求 | 对象 |
|---|---|---|
| R1 | 查看系统配置与状态（CPU/内存/磁盘/网络/服务/Top 20 进程） | Hub（已实现，实时）、Peer（本设计，按需） |
| R2 | 查看进程（只读；不提供远程结束） | Hub、Peer |
| R3 | 修改防火墙端口策略 | Hub（Peer 不提供，见 §4.3） |
| R4 | 管理 SSH 公钥 | Hub、Peer |

非目标：Web Shell、任意命令执行、持续监控/告警、Peer 守护进程、批量下发到多台主机。

## 2. 总体链路

```
浏览器（点按钮）
  → Worker  POST /api/v1/nodes/:hubId/apps/host-ops/actions/<verb>   （现有自定义动作透传 + 审计）
  → Hub Agent（8880，现有 HMAC 通道）
      target = "self"      → 本机直接执行 khc-host <verb>
      target = "<peerId>"  → ssh（经 WG）→ Peer 上的 khc-host <verb>
  ← JSON { ok, data | error }
```

- Hub 与 Peer 走**同一个脚本、同一套动词、同一份输出格式**；区别只是是否经过 SSH。
- 读动作同步返回；预算：SSH `ConnectTimeout=4s`、整体 6s，以满足 Worker 侧 8s 超时（`tcp-fetch`）。超时返回明确错误码，不重试。
- 结果**不落 D1**：前端仅在内存里保留最近一次结果，并显示“数据来自 N 分钟前”。写动作照常进 `audit`。

## 3. Peer 端：受限公钥 + 静态脚本

### 3.1 authorized_keys 一行

```
restrict,command="sudo -n /usr/local/sbin/khc-host --peer",from="<Hub 的 WG IP>" ssh-ed25519 AAAA… khc-hub-<hubId>
```

- `restrict`（OpenSSH ≥ 7.2）：禁 pty、端口转发、agent 转发、X11。
- `command=`：无论客户端请求什么命令，都只运行 `khc-host`；客户端想执行的动词从 `SSH_ORIGINAL_COMMAND` 读取。
- `from=`：只接受来自 Hub WG 地址的连接。

### 3.2 运行身份

| 方式 | 说明 | 结论 |
|---|---|---|
| 专用用户 `<ssh-user>` + sudoers 只放行 `/usr/local/sbin/khc-host --peer` | root 权限只给这一个受限命令 | **默认** |
| 直接 root + `PermitRootLogin forced-commands-only` | 少一个用户，但要改 sshd_config | 可选 |
| 普通用户无 sudo（无 root Peer） | 只能读，写动作返回 `E_NO_PRIV` | 自动降级 |

sudoers：`<ssh-user> ALL=(root) NOPASSWD: /usr/local/sbin/khc-host --peer`。

### 3.3 脚本 `khc-host`

- 单文件 Python 3（≥3.8，仅标准库）；由 `agent/package.sh` 从 `agent/khc/ops.py`（采集函数）+ `agent/adapters/host_ops/khc_host.py`（动词实现）拼成，**保证 Hub 与 Peer 的采集逻辑同源**。
- 文件属主 root、权限 0755；**不运行、不开机启动、无 systemd 单元**（防火墙持久化单元除外，见 §5.3）。
- 协议：动词来自 `SSH_ORIGINAL_COMMAND`（本机执行时来自 argv），参数是 stdin 上的一个 JSON 对象（≤64 KB）；stdout 输出一个 JSON 对象（≤1 MB）；退出码 0 = 已产生合法 JSON。
- 输出统一包：`{ "ok": true, "v": "<脚本版本>", "data": … }` 或 `{ "ok": false, "v": …, "error": { "code": "E_…", "message": "…" } }`。
- 未知动词、参数校验失败 → `E_BAD_REQUEST`，不做任何事。

### 3.4 更新（面板一键离线签名升级 + 手动兜底）

Peer 上的静态脚本禁止 Hub **无签名覆盖**（防止 Hub 失陷即可换成任意代码）；支持通过内置离线发布公钥校验的 `self.upgrade` 完成面板一键升级：

1. CI 用离线私钥对单文件 `khc-host` 签发 `{kind:"khc-host-script-v1", version, sha256}` 签名束（`/agent/khc-host-signatures.json`，保留最近 5 个脚本版本）。
2. 面板在「Peer 脚本过旧」横幅对 `1.10.0+` 节点提供「一键升级脚本」（抽屉内原地 L2 确认）及旁侧「手动命令」兜底；早于 `1.10.0` 的存量脚本只展示更新命令引导最后一次手动过渡。
3. **七重安全护栏**：`self.upgrade`（仅 `--peer` 模式可用、`stdin ≤ 512 KiB`）只替换 `/usr/local/sbin/khc-host`（绝不触碰 WG/SSH/防火墙/业务服务），依次执行 Peer 本地 Ed25519 验签（与 `release_verify.py` 同源公钥）、防降级（`target < current` 报 `E_DOWNGRADE_FORBIDDEN`）与同版本幂等、2 MiB 流式解压上限与 sha256 核对、防软链与 ≥10 MiB 磁盘预检、同目录临时文件 `py_compile` + `--peer version` 替换前自检，以及 `.bak` 备份 + 原子 `os.replace` + 切换后复验失败自动回滚（`E_UPGRADE_ROLLED_BACK`）。

## 4. 动词（白名单，一期）

| 动词 | 读/写 | 参数 | 说明 |
|---|---|---|---|
| `version` | 读 | — | 脚本版本、Python 版本、root、nft 可用性及缺包可装能力（`nftInstallable` / `nftUnavailableReason`） |
| `status` | 读 | — | 与 `/state.ops` 同构（`agentOpsSchema`），前端直接复用 #007 卡片 |
| `processes` | 读 | `{ sort: "cpu"\|"mem", limit≤200 }` | pid、ppid、user、startTime、cpu、mem、cmdline（截断 512 字符）；CPU% 为同请求内两次采样（间隔 0.5 秒）求差，先对全部进程采样、排序后再截 Top N；面板默认只取 Top 20 |
| `svc.list` | 读 | — | 只返回系统级 failed + 面板受管单元（`caddy` / `khc-*` / `wg-quick@*`），以及 `khc-app-*` 应用用户的 `systemd --user` 受管/失败单元（附 `scope="user"` 与 `user`） |
| `svc.catalog` | 读 | `{ controlPort? }` | 服务目录（ADR-0027）：本机存在的我方单元与常见服务（含已停止的），加上目录外的 failed 单元；每项含分组、运行/自启状态、内存、按单元归属的监听端口与 PID、可执行动作与不能停止的原因。目录定义以 `khc_host.py` 为准 |
| `svc.start` / `svc.stop` | 写 | `{ unit, user?, controlPort? }` | 仅限目录内单元，且仅 Hub `self` + `root`；`stop` 不改开机自启。控制通道单元拒绝停止（`E_PROTECTED`）：`khc-agent`；Agent 只监听回环时的 `cloudflared*` / `caddy`；监听节点接入端口 `controlPort` 的单元 |
| `pkg.status` | 读 | `{ unit }` | 仅 `caddy.service` / `cloudflared[@*].service`（ADR-0028）：已装与候选版本、是否有软件源、能否添加、上次升级结果；不联网 |
| `pkg.check` / `pkg.add-repo` | 写 | `{ unit }` | 长任务，仅 Hub `self` + `root`。`check` 执行 `apt-get update`；`add-repo` 仅给没有源的 cloudflared 写入 Cloudflare 官方源 |
| `pkg.upgrade` | 写 | `{ unit, version, controlPort? }` | 长任务，仅 Hub `self` + `root`。`version` 必须等于当前候选版本；保留现有配置；服务没有恢复运行时换回原二进制（软件包记录仍是新版本）。控制通道服务的重启与检查脱离 Agent 执行，返回 `delayed: true` |
| `vendor.list` | 读 | — | 本机检测到的云厂商预装组件（ADR-0029）：单元、残留进程、可用的卸载途径与不能卸载的原因。清单以 `khc_host.py` 为准 |
| `vendor.disable` / `vendor.enable` | 写 | `{ id }` | 长任务，仅 Hub `self` + `root`；对组件单元 `systemctl disable/enable --now`（有厂商守护进程的先 `--stop`、启用后 `--start`），回读进程是否仍在；阿里云云安全中心不支持停用 |
| `vendor.uninstall` | 写 | `{ id, confirm }` | 长任务，仅 Hub `self` + `root`；`confirm` 须等于 `id`。只用 `snap remove`、`apt-get purge`（连带删除其他包时拒绝）或节点上属 root 且他人不可写的厂商脚本（在脚本所在目录执行；有守护进程的先 `--delete`）；不下载脚本、不删目录；阿里云云安全中心须到控制台卸载 |
| `svc.slim-list` | 读 | — | 只返回 12 项保守白名单（`docs/plans/host-ops-toolbox-2026-11-26.md` §4.1）中本机存在的单元组、内存（`MemoryCurrent`）与运行状态；存在 snap 应用或无法核实时对 `snapd` 标 `blocked=true` |
| `svc.logs` | 读 | `{ unit, user?, lines≤200 }` | `journalctl` 尾读（带 `user` 时按 `_UID` + `_SYSTEMD_USER_UNIT` 读应用用户日志），默认 100、上限 200 行 |
| `svc.restart` | 写 | `{ unit, user? }` | 受保护单元拒绝；带 `user`（仅限 `khc-app-*`）时通过 `runuser` 调 `systemctl --user restart`；重启后回读 `is-active`。控制通道单元经 `systemd-run` 延迟 2 秒执行，先返回 `delayed: true` |
| `svc.reset-failed` | 写 | `{ unit, user? }` | `systemctl [--user] reset-failed`：只清失败标记，不启动也不改配置；受保护单元与 `user` 白名单规则同 `svc.restart`；回读 `stillFailed`。**仅 Hub 自身可用**，不在 `PEER_SAFE_WRITE_VERBS` |
| `svc.disable` / `svc.enable` | 写 | `{ unit }` | 仅限 12 项保守白名单且仅 Hub `self` + `root`（白名单外返回 `E_PROTECTED`）；`snapd` 停用前再检 `snap list`；成组执行 `systemctl disable/enable --now`（service + socket/timer）并回读状态，只停用不卸载 |
| `logs.errors` | 读 | — | 最近 24 小时 `journalctl -p 0..3` ≤ 50 条（每条 ≤ 300 字、统一脱敏）+ 内核 OOM 记录；一次 OOM 只算一条（附 ≤ 5 行上下文），返回时间、级别、脱敏后文本与条数；Peer 可读 |
| `logs.security` | 读 | — | 按需只读统计近 24 小时 `sshd` 爆破/握手失败/限流次数（扫描上限 2000 行、超时 2s）与 Top 5 合法源 IP（不回显用户名/原始日志），达到 ≥50 / ≥500 次由 `/state` 120s 缓存上报诊断问题，不落 D1 |
| `fw.show` | 读 | — | 返回 `table inet khc_fw` 规则、当前模式（`open` / `allowlist`）、`closePublicSsh`、面板受管应用端口与 WireGuard 内网接口信息 |
| `fw.apply` | 写 | `{ rules, mode?, closePublicSsh?, baseRev }` | 见 §5（含 60 秒未确认自动回滚） |
| `fw.confirm` | 写 | `{ token }` | 取消 60 秒回滚定时器 |
| `keys.list` | 读 | `{ user? }` | 返回目标用户 authorized_keys（标注 `restricted`/`hubKey`）、`loginKeyCount`、`users`（可登录 + 通道账号）、`defaultLoginUser` 与 `sshd` 状态 |
| `keys.add` | 写 | `{ user?, publicKey, label }` | 只写进标记块（确保 `.ssh` `0700`、file `0600` 及目标属主；Hub 遇只读沙箱走 `systemd-run`） |
| `keys.remove` | 写 | `{ user?, fingerprint }` | 只删标记块内条目；禁止删 Hub 运维公钥及关闭密码状态下最后一把登录公钥 |
| `ssh.set-auth` | 写 | `{ passwordAuthentication, user? }` | 切换 `PasswordAuthentication`/`KbdInteractiveAuthentication` 并固定 `PubkeyAuthentication yes`（含防锁死护栏、自动放行 `root` 密钥与 `sshd -t` 回滚；Hub + Peer 可用） |
| `cron.list` | 读 | — | 只列 `/etc/cron.d` 下 `khc-*` 受管条目与面板外文件（只读展示） |
| `cron.set` | 写 | `{ name, content?, enabled?, remove? }` | 只写 `/etc/cron.d/khc-<name>`；内容严格校验（见 §4.2） |
| `tune.status` | 读 | — | 聚合返回本机 Swap 现状、BBR 内核支持与状态、journald 占用/限额、APT 缓存占用（只读） |
| `tune.swap` | 写 | `{ action: "create"\|"remove", sizeGb?: 1\|2\|4 }` | 经 `call_task` + `systemd-run` 创建/关闭 `/swapfile`（校验不与已有 swap 叠加、可用空间 `>= sizeGb+1G`、Btrfs `chattr +C`、`0600`、fstab `# khc-managed-swap` 与 `vm.swappiness=10`；fstab 严格读取，读失败/非 UTF-8/为空即中止，改写前备份 `fstab.khc-bak`、写后 `findmnt --verify` 校验失败即恢复；关闭时若受管 Swap 已用 `> 0`，要求可用内存 − Swap 已用 ≥ `256 MB`（1 GiB 以下按 `max(64 MiB, MemTotal/5)` 封顶），否则 `E_CONFLICT`） |
| `tune.bbr` | 写 | `{ enabled: bool }` | 写/删 `/etc/sysctl.d/99-khc-bbr.conf` 并即时切换 `fq + bbr`（内核不支持返回 `E_UNSUPPORTED`） |
| `tune.journal-vacuum` | 写 | `{ maxSizeMb?: 50..500, vacuumDays?: 2..30 }` | 写 `/etc/systemd/journald.conf.d/99-khc.conf`（`SystemMaxUse`）、配置变更时重启 journald，并按 `--vacuum-time=<vacuumDays>d`（先 `--rotate`）与 `--vacuum-size` 清理日志 |
| `tune.apt-clean` | 写 | — | 仅 Debian/Ubuntu 执行 `apt-get clean` 释放缓存并返回释放字节数 |
| `self.upgrade` | 写 | `{ signatureEnvelope, scriptGzB64 }` | 仅 `--peer` 模式可用（`stdin ≤ 512 KiB`）：校验离线 Ed25519 签名、防降级、本机自检并原子替换 `/usr/local/sbin/khc-host`（保留 `.bak` 并支持复验失败自动回滚） |

`user` 默认 `root`（`keys.*` 写操作及读取要求 `/etc/passwd` 存在该用户且家目录可用）。

Peer 放行 `PUBLIC_VERBS` 中除 `WRITE_VERBS` 外的全部只读动词（含 `logs.errors`）与 `PEER_SAFE_WRITE_VERBS`（见 §4.3）；其余写动词在 `target != self` 时返回 `E_PEER_FORBIDDEN`。

### 4.1 进程只读

- 生产路径：执行一次 `ps -eo pid,ppid,%cpu,rss,uid,etimes --sort=-cpu|mem` 取元数据，
  对入选的 Top N 行读取 `/proc/<pid>/comm` 与 `cmdline`；采集窗口内已退出的进程（典型是
  `ps` 自身）读不到这两者，直接丢弃，不返回名字与命令行都为空的条目；不逐 PID 全量读取
  `/proc`（fixture 测试走 `_collect_processes_proc`）。
- `cpu` 是同一请求内两次读取 `/proc/<pid>/stat` 的 `utime+stime` 求差，间隔 0.5 秒：
  `差值 / (CLK_TCK × 0.5) × 100`，100 表示单核跑满；窗口内新建或退出的进程按 0 计。
  两次采样之间用可注入的 `SLEEP`，测试不真的等待。
- 面板默认只请求 Top 20；协议上限仍为 200，避免一次拉回整机进程表。
- `processes` 不提供结束进程的动词；`E_PROTECTED` 仅保留给 `keys.*`。

### 4.2 定时任务（cron）校验

校验的**唯一权威在 `khc-host`**（面板只保留名称字符集/长度的即时提示，内容错误由 Agent 400 返回并带行号）：

- 每行必须是 `/etc/cron.d` 格式：`分 时 日 月 周 用户 命令`；
- 5 段时间字段只接受 `*`、数字、区间 `a-b`、步长 `*/n` 或 `a-b/n`，可逗号列举；越界数字与字母缩写拒绝；
- **拒绝 `@reboot` / `@daily` 等快捷表达式**（开机自启请用 systemd / `svc.*`）；
- 拒绝 shell 分隔符 `;`、`&&`、`||`、`|`、反引号、`$(`，避免一行注入多条命令；
- 最多 100 行、单行 ≤512 字符、不允许控制字符。


### 4.3 Peer 能力矩阵（2026-11-30 主人定，Agent 0.13.0 / host-ops 适配器 1.3.0）

Peer 抽屉「运维」标签：状态卡 + 「服务 / 进程 / 清理与优化 / SSH 公钥」四段，复用 Hub 运维页组件（`target = <peerId>`）。顶部只有一个「刷新」（重拉状态并失效该 Peer 的全部 host-ops 查询）；打开标签只自动拉一次状态。

| 能力 | Peer | 动词 | 说明 |
|---|---|---|---|
| 状态（CPU/内存/磁盘/服务/运行时长） | 只读 | `snapshot` | 健康卡；内存 → 进程段，磁盘 → 清理与优化，服务 → 服务段 |
| 进程 | 只读 | `snapshot{processes,sort:"mem",limit:10}` | 只看内存占用前 10；点行看详情（名称、PID、用户、CPU、内存、启动时间、完整命令）；不提供结束进程 |
| 服务 | 看日志 + 重启 | `svc.catalog`（旧脚本回落 `svc.list`） / `svc.logs` / `logs.errors` / `svc.restart` | 无启动/停止、升级、云厂商组件、精简、停用/启用、清除失败状态 |
| 清理 | 写 | `tune.journal-vacuum` / `tune.apt-clean` | journald 首次限 100M，之后按 2 天归档清理；APT 缓存清理 |
| 优化 | 写 | `tune.swap` / `tune.bbr` | Swap 开启/关闭走 L2 确认（关闭前 Peer 脚本侧校验可用内存余量，不足 `E_CONFLICT`）；`call_task` 经 SSH 时沿用长任务超时（`tune.swap` 900s，其余 180s） |
| SSH 访问与公钥 | 读 + 写 | `keys.list` / `keys.add` / `keys.remove` / `ssh.set-auth` | 扫描本机可登录用户、管理 `authorized_keys`、受限公钥标注与安全开关密码登录；Hub 运维公钥受保护 |
| 脚本版本 | 仅 `--peer` 一键签名升级 / 过旧提示 | `snapshot` / `self.upgrade` | `≥ 1.10.0` 抽屉内原地 L2 确认一键升级（旁侧保留「手动命令」兜底）；`< 1.10.0` 给手动更新命令，写按钮禁用 |
| 防火墙 / 定时任务 / 服务精简 | 不提供 | — | Agent 返回 `E_PEER_FORBIDDEN` |

- 写按钮禁用并显示原因：节点离线 / 控制面只读 → 无 root（`E_NO_PRIV`）→ 脚本过旧。
- 二级内容（日志、进程详情、添加公钥、Swap）在 Peer 抽屉上叠一层 Drawer；L2 确认在抽屉内原地展开，不再叠 Dialog（ui-guidelines §8.3）。

## 5. 防火墙（nftables）

### 5.1 管理边界

- **只管理自己的表 `table inet khc_fw`**（`input` 链，`priority filter - 5`），支持 `open`（`policy accept`，默认兼容）与 `allowlist`（「仅开面板应用」，`policy drop`）两种模式；其他表/iptables 规则不再修改。
- **allowlist 模式自动放行**：回环 `lo`、`ct state established,related`、ICMP/ICMPv6、来自 Hub WG IP 流量、`agent` 实测监听端口、WireGuard 端口以及 Agent `ports.json` 登记的面板应用端口，并在提交后通过回读校验验证 `policy drop`。
- **关闭公网 SSH 22（仅 Hub `self` 的 `allowlist` 模式可选）**：移除公网 SSH 22 全局放行，同时按 `/etc/wireguard/*.conf` 自动保留 WireGuard 内网接口/网段 SSH 访问；面板侧要求 L3 强确认（节点名 + VNC 控制台可用勾选），仍保留 60 秒未确认自动回滚。
- 语义写清楚：本表里的 `drop` 会生效；本表里的 `accept` **不能**放行被其他表拦截的流量（界面上明确提示）。
- 检测不到 `nft` 时 `fw.*` 返回 `E_UNSUPPORTED`；当内核支持 `nf_tables` 且运行在 Hub `root` 下仅缺系统包时，面板提示去重横幅并允许经 L2 确认调用 `install_nftables`（仅 Hub `self`）安装，其他功能照常。

### 5.2 规则模型

```json
{ "rules": [ { "id": "r1", "action": "allow|deny", "proto": "tcp|udp", "port": "22|8000-8100", "source": "0.0.0.0/0|10.8.0.0/24", "note": "…" } ] }
```

- 强制保留（脚本侧兜底，不信任调用方）：SSH 实际监听端口、WireGuard 监听端口、来自 Hub WG IP 的所有流量、Hub 本机的 8880，以及 `ct state established,related`。任何会拦截它们的规则返回 `E_LOCKOUT`。
- `baseRev` 是 `fw.show` 返回的当前内容哈希，不一致返回 `E_CONFLICT`（防止两处同时改）。

### 5.3 应用与自动回滚

1. 生成新规则文件，`nft -c -f` 语法检查，失败返回 `E_INVALID`；
2. 备份当前 `khc_fw` 表；
3. `systemd-run --on-active=60 --unit=khc-fw-rollback-<token>` 预约回滚到备份；
4. 应用新规则，返回 `{ token }`；
5. Hub **新建一条** SSH 连接调用 `fw.confirm`，成功则停止回滚定时器并持久化；连不上则 60 秒后自动恢复。
6. 持久化：写 `/etc/khc-host/fw.nft`，由 oneshot 单元 `khc-fw.service`（开机加载一次，不常驻）恢复。

Hub 本机（`target=self`）同样走这套流程，确认动作由 Worker 再发一次请求完成——面板能连上 Hub 才算成功。

## 6. SSH 访问与公钥管理

- **用户探测**：`keys.list` 扫描 `/etc/passwd` 返回交互登录账号（`root` 及 shell 可交互的普通账号，排除 `nologin`/`khc-app-*`）及 `khcops` 通道账号，支持直接向任意登录账号写入公钥。
- **权限与受限识别**：只维护 `# >>> khc managed >>>` 标记块；自动保证 `.ssh` `0700`、文件 `0600` 与目标属主（Hub 受 `ProtectHome=read-only` 拦截时经 `systemd-run` 写入）。前缀含 `command=`/`restrict` 的云镜像陷阱行标记为 `restricted`，不计入可登录公钥数 `loginKeyCount`。
- **防锁死策略（`ssh.set-auth` 与 `keys.remove`）**：
  1. 关闭密码登录前校验目标账号 `loginKeyCount >= 1`（否则 `E_LOCKOUT`）；密码关闭期间禁止删该账号最后一把可登录公钥（`E_LAST_KEY`）；
  2. 目标为 `root` 且当前 `PermitRootLogin` 为 `no` / `forced-commands-only` 时自动改为 `prohibit-password`；
  3. 有 `sshd_config.d/*.conf` `Include` 时写 `/etc/ssh/sshd_config.d/00-khc-ssh.conf`，否则写 `sshd_config` 顶部受管块；执行 `sshd -t` 与 `systemctl reload ssh/sshd`，失败自动回滚。
- **密钥对托管**：全局 SSH 密钥库支持生成/导入/AES-256-GCM 加密托管客户端私钥，详见 ADR-0024；本页 `khc-host` 仍只接收公钥写入，节点上不留用户私钥。

## 7. Hub 端：适配器 `host-ops`

### 7.1 文件

```
agent/adapters/host_ops.py            适配器：配置渲染、SSH 调用、动作
agent/adapters/host_ops/khc_host.py   脚本动词实现（与 ops.py 一起打包成单文件 khc-host）
agent/tests/test_host_ops.py          假 SSH runner + fixture /proc
apps/web/src/apps/host-ops/          Hub 运维页分段组件 + Peer「运维」Tab（PeerOpsPanel，复用同一组分段，不新增路由）
```

验收：`git diff --stat` 不出现 `apps/api/`、`migrations/`、`packages/contracts/`、`agent/khc/`。若前端需要类型，在 `apps/web/src/apps/host-ops/` 内本地定义 zod，`status` 复用已有 `agentOpsSchema`。

### 7.2 配置文档（`app_configs`，走 plan/apply）

```json
{
  "peers": {
    "<peerId>": { "enabled": true, "host": "10.8.0.12", "port": 22, "user": "<ssh-user>", "hostKey": "ssh-ed25519 AAAA…" }
  }
}
```

- `render` 产出 Agent 数据目录下的 `host-ops/known_hosts`（0600）。
- `host` 默认取 WireGuard 适配器里该 Peer 的地址，可手改（例如本机/内网转发端口地址）。

### 7.3 Hub 的 SSH 密钥

- `install` 时在 Agent 数据目录生成 `host-ops/id_ed25519`（0600），私钥永不离开 Hub、不进 D1、不在任何响应里出现。
- 动作 `hub_pubkey`（读）返回公钥，供界面展示与生成接入命令。

### 7.4 SSH 调用参数（固定，不可由调用方覆盖）

```
ssh -i <data>/host-ops/id_ed25519 -p <port>
    -o BatchMode=yes -o IdentitiesOnly=yes
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<data>/host-ops/known_hosts
    -o ConnectTimeout=4 -o ServerAliveInterval=2 -o ServerAliveCountMax=1
    -T <user>@<host> <verb>
```

- 参数 JSON 走 stdin；整体超时 6 秒（`fw.apply` 例外，见 §8）。
- 主机密钥不匹配 → `E_HOSTKEY_CHANGED`，不提供“自动接受”。

### 7.5 适配器动作

| 动作 | 模式 | 说明 |
|---|---|---|
| `hub_pubkey` | sync 读 | Hub 运维公钥 |
| `probe` | sync 读 | `ssh-keyscan` 取 Peer 主机密钥指纹；传入 `verify: true` 时用临时 `known_hosts` 试跑一次 `version` 验证接入就绪 |
| `call` | sync，读/写由动词决定 | `{ target: "self" \| "<peerId>", verb, params }`；写动词记审计（target、verb、参数摘要、结果） |
| `install_nftables` | task 写（仅 Hub `self`） | 固定白名单调用 `khc.pkg.ensure_packages(["nftables"])` 安装系统包，不接受外部包名参数；Peer 目标返回 `E_PEER_FORBIDDEN` |

## 8. 错误码

| 码 | 含义 | 界面提示 |
|---|---|---|
| `E_NOT_ONBOARDED` | 该 Peer 未接入 | 显示接入步骤 |
| `E_SSH_TIMEOUT` | 4 秒内连不上 | 检查 WG 握手与 Peer sshd |
| `E_SSH_DENIED` | 公钥被拒 | 重新执行接入命令 |
| `E_HOSTKEY_CHANGED` | 主机密钥变化 | 核对后在设置里重新确认指纹 |
| `E_SCRIPT_MISSING` / `E_SCRIPT_OLD` | 脚本缺失/过旧 | `1.10.0+` 显示一键升级 + 手动命令；`< 1.10.0` 显示更新命令 |
| `E_SIGNATURE_INVALID` / `E_SIGNATURE_MISSING` | 脚本签名缺失或校验失败 | 拒绝升级并保留原脚本，可刷新重试或改用手动命令 |
| `E_DOWNGRADE_FORBIDDEN` | 目标版本低于当前脚本 | 拒绝降级 |
| `E_DISK_FULL` | 安装目录可用空间不足 10 MiB | 中止升级，原脚本未改动 |
| `E_SELF_TEST_FAILED` | 新脚本语法或 `version` 自检失败 | 替换前拦截，原脚本未改动 |
| `E_UPGRADE_ROLLED_BACK` | 原子替换后复验异常 | 已自动从 `.bak` 回滚 |
| `E_UPGRADE_UNSUPPORTED` | Peer 脚本早于 `1.10.0` | 引导在终端执行最后一次手动更新命令 |
| `E_RUNTIME_MISSING` | 主机缺 `python3`，`khc-host` 的 shebang 无法执行 | 提示安装 `python3-minimal` 后重跑接入命令 |
| `E_NO_PRIV` | 无 root（非 root Peer） | 仅可查看 |
| `E_PROTECTED` / `E_LOCKOUT` / `E_LAST_KEY` | 护栏拦截 | 说明原因 |
| `E_CONFLICT` | 防火墙已被他处修改 | 刷新后重试 |
| `E_UNSUPPORTED` | 无 nft | 防火墙功能不可用 |
| `E_COMMAND_TOO_LONG` | 接入命令超过单参数上限 | 升级 Hub 的 Agent 后重新生成 |
| `E_PEER_FORBIDDEN` | Peer 目标调用了仅限 Hub `self` 的动词（防火墙、定时任务、服务启停、升级与精简、云厂商组件、清除失败状态等） | 说明该操作仅限 Hub 本机；Peer 面板本就不提供入口（§4.3） |

`fw.apply` 与 `tune.swap` / `tune.journal-vacuum` / `tune.apt-clean` 可能超过 6 秒：走既有 `call_task`（mode=task），UI 轮询任务结果（见 `docs/host-ops-async.md`）。

## 9. 首次接入流程（每台 Peer 一次）

1. 未接入 Peer 打开「运维」标签后，自动生成并展示**一条命令**（内含脚本、Hub 公钥、Hub WG IP，`gzip` + `base64` 内联，不依赖任何下载；WireGuard 未上线且非自持私钥时自动前置幂等 WG 安装脚本）。主人复制后在 Peer 上以 root 执行一次。命令**首步做 `python3` 前置检查**，缺失时打印安装提示并以 `exit 90` 中止（不落地半截配置）；随后创建 `<ssh-user>`、写 sudoers（`visudo -c` 校验）、放置脚本、写入受限公钥；命令整体必须小于内核单参数上限（`MAX_ARG_STRLEN` 128 KiB），超过时返回 `E_COMMAND_TOO_LONG` 而不是给出一条必然失败的命令；
2. 面板通过 `probe(..., { verify: true })`（TOFU 首次接入）检查 SSH 连通与 `khc-host version`；真正就绪后自动保存 `hostKey` 并写入配置（plan/apply），直接进入运维面板，不再需要人工核对指纹（后续密钥变更仍按 `E_HOSTKEY_CHANGED` 拦截）。
3. 自动拉取 `status`，显示 Peer 运维状态。

卸载命令同样在界面提供：删受限公钥、脚本、sudoers、`<ssh-user>`、`khc_fw` 表与 `khc-fw.service`。

## 10. 测试与验收

- 单测：脚本各动词（fixture `/proc`、假 `nft`）、护栏（PID 复用、受保护进程、锁死规则、最后一把钥）、SSH 参数不可注入、输出超限截断。
- staging 真机：vm1-HK 作 Hub，独立 Peer（Debian 12 LXD，WG 10.99.0.3）作 Peer：
  - 未接入 → 接入 → `status` 在 6 秒内返回并与 Peer 上 `top`/`df` 一致；
  - 结束一个测试进程；尝试结束 sshd 被拒；
  - 防火墙新增一条 deny 后确认生效；故意加一条拦截 Hub WG IP 的规则被拒；模拟确认失败，60 秒后自动回滚；
  - 添加/移除一把公钥；尝试移除 Hub 运维公钥被拒；
  - 改 Peer 主机密钥后显示 `E_HOSTKEY_CHANGED`。


## 11. 实现落点与验收记录（2026-10-26）

- 适配器：`agent/adapters/host_ops.py`（1.0.0）
- Peer 脚本：`agent/adapters/host_ops/khc_host.py`（与 `agent/khc/ops.py` 打包成单文件 `khc-host`）
- 测试：`agent/tests/test_host_ops.py`（132 项）；全量 Agent **572 项**、前端/Worker **93 项**
- UI：`apps/web/src/pages/hostops/`（不新增路由；VM 卡片 + WireGuard Peer 抽屉「运维」）
- 动作：`hub_pubkey` / `probe` / `onboard` / `call`；`call` 的**读写按 verb 判定**（适配器 `is_write` 钩子，只读动词不抢节点级写锁，也不要求幂等键），写动词之间仍串行；Hub self 进程内执行只在赋值运行期全局时短暂加锁，不包住动词本身，慢写动词进行中只读调用照常并发
- 长耗时动作：`call_task`（mode=task）供 `fw.apply` 使用；UI 轮询任务结果（见 `docs/host-ops-async.md`）
- 写动作审计：适配器在动作信封返回 `audit{write,target,verb}`；Worker 通用记录 `host-ops.call`（只记 target/verb/ok/error，不记参数内容）

### 真机验收（vm1-HK 作为 Hub + Peer 自测）

- 接入命令 `bash -n` 通过、内联 base64、无下载；执行后 `<ssh-user>` + sudoers + `/usr/local/sbin/khc-host` + 受限公钥就绪；
- `probe` 返回主机指纹；`onboard` 返回 hubWgIp/脚本版本；写入 peers + plan/apply 生成 known_hosts；
- `call self/peer` 的 version/status/processes 正常；Peer status CPU/内存/磁盘/服务/DNS/路由/Top 进程与真实主机一致；
- 进程列表只读；不再提供 `kill` 动词与面板入口（`khc-host` 1.1.1）。
- `fw.apply` 锁定规则返回 `E_LOCKOUT`；测试网段规则可 apply + 60s 回滚 token + confirm 持久化；空规则清空成功；
- `keys.add/list/remove` 正常；Hub 公钥标记 `hubKey=true/removable=false`，删除被拒；标记块外手工 key 只读；
- 脚本版本低于期望返回 `E_SCRIPT_OLD`（不自动覆盖）；SSH 主机密钥不匹配返回 `E_HOSTKEY_CHANGED`。

### 已知环境前提 / 限制

- Peer 必须预装 `python3`（`khc-host` 的 shebang 是 `#!/usr/bin/env python3`）。接入命令已内建前置检查：缺失时直接中止并给出安装提示（`E_RUNTIME_MISSING`），不再等到第一次 `version` 调用才暴露、也不会被误报成 `E_SCRIPT_MISSING`。
- Peer 必须开启 `PubkeyAuthentication yes`；接入命令不自动改 sshd（测试机默认关闭，需要运维开启后重启/reload ssh）。
- 专用用户 `<ssh-user>` 的 shell 必须是可执行 shell（当前 `/bin/sh`）；`nologin` 会让 OpenSSH 的 forced command 返回 "This account is currently not available"。
- `fw.apply` 最坏可能超过 6 秒，走 `call_task`；同步读动作仍为 6s 超时，超时返回 `E_SSH_TIMEOUT`，不重试。
- `E_SCRIPT_OLD` 当前严格拒绝旧脚本（即使旧脚本认识该动词），便于 UI 明确提示更新。


### nft 替换修复（issue #12，2026-10-26）

- 根因：nft 对已存在的 table/chain 执行声明式文件是**追加**，旧规则残留、空规则清不清、60s 回滚会把旧规则叠加到新规则。
- 修复：`khc-host` 的 `build_ruleset()` 与回滚文本统一以 `table inet khc_fw {}` + `delete table inet khc_fw` 开头，同一 `nft -f` 事务内原子替换；空备份同样先 delete。
- 真机复测（vm1-HK）：
  1. apply A（deny tcp/65001）→ confirm；apply B（deny tcp/65002）→ confirm；`nft list table inet khc_fw` 只有 65002；
  2. apply C（deny tcp/65003）不 confirm；65s 后自动回滚，`nft list table` 仍只有 65002；
  3. 空规则 apply + confirm 后规则清空。


### 独立 Peer 真机 E2E（2026-10-27，issue #14 关闭）

- 拓扑：Hub `vm1-HK`（WG `10.99.0.1`）── WireGuard ── 独立 Peer（Debian 12 LXD，WG `10.99.0.3`）；Peer 上 `python3`/`wireguard-tools`/`nft`/`<ssh-user>` 就绪。
- 执行：在 Hub 上以 Agent 模式跑 `scripts/host-ops-peer-e2e.sh`（`E2E_WRITES=1 E2E_ALLOW_USER_CREATE=1 E2E_FW_WAIT=65`；`HOST_OPS_CONFIG_FILE` 指向 host-ops 配置；带外 root 私钥）。
- **结果：PASS=99 / FAIL=0 / SKIP=2**（T01–T11）。
  - 独立 Peer `version/status/processes`（只读）、keys add/list/remove + Hub 公钥保护 + 最后一把钥、`E_HOSTKEY_CHANGED`、`from="10.99.0.1"` 正向接入均通过。
  - `fw.apply A/B` confirm 后 nft 只保留 B；`fw.apply C` 不 confirm，65s 自动回滚，nft 仍只剩 B；原始规则恢复。
  - SKIP：反向 `from=` 实测（缺 `HUB_PUBLIC_IP`+`PEER_PUBLIC_HOST`）、`E2E_EXEC_ONBOARD=1` 执行（本次接入已手工完成）。
- 脚本修复（E2E 发现）：Agent 直连补 `idempotencyKey`；`config` 放 body 顶层；`{"params":...}` 单层归一化；断言改用 JSON 解析；防火墙测试源改 `192.0.2.0/24`；短命 sshd 回退 PID 1。
- 未解决：Peer 需预装 `python3`（本次首次 `version` 报 `/usr/bin/env python3` 缺失，安装后恢复）；建议安装脚本前置检查。
