# Peer 运维脚本面板一键签名升级（提案）

> 状态：已实施 ｜ 最后核验：2026-12-05 ｜ 关联：`docs/host-ops.md`、`ADR-0007`、`docs/security-boundaries.md`

> 2026-12-05 已拍板：P-1=A（抽屉内原地展开 L2 确认）/ P-2=A（旁侧保留手动命令兜底）；按主人安排暂缓合入 `main`，待下一项任务完成后统一合入发版。

---

## 1. 背景与痛点

1. 现行 `ADR-0007` 与 `docs/host-ops.md` §3.4 为防止「Hub 失陷后顺着 WireGuard SSH 把 Peer 上的受限脚本替换成任意恶意脚本」，刻意禁止了远程覆盖 `/usr/local/sbin/khc-host`。
2. 每次 Hub Agent 随脚本新能力推进 `SCRIPT_VERSION` 后，存量 Peer 的运维抽屉全部写按钮都会因 `E_SCRIPT_OLD` 被禁用，主人必须逐台登录 Peer 终端粘贴长命令手动更新，维护摩擦高。
3. 仓库现已具备成熟的离线 Ed25519 发布签名链（私钥 `AGENT_RELEASE_SIGN_KEY` 只在离线 / CI 阶段使用，不进 Worker 或 Hub Agent 运行时）。可以在**不装 Peer 常驻进程、不要求 Peer 联网、不降低安全边界、冻结核心零改动**的前提下，实现面板内谨慎一键升级。

---

## 2. 方案对比与推荐

### 2.1 传输路径与信任链方案对比

| 方案 | 做法 | 安全与可靠性评估 | 结论 |
|---|---|---|---|
| **A（推荐）：离线 Ed25519 签名静态包 + 既有 Hub→WG→Peer SSH 投递 + Peer 本地独立验签** | CI 在 `build-agent-release.sh` 中用 `AGENT_RELEASE_SIGN_KEY` 对 `HostOps().build_script()` 签发 `/agent/khc-host-signatures.json`（保留最近 5 版）。面板点击升级时取回签名信封并经既有 `host-ops` `call` 动作触发 `self.upgrade`；Hub 先本机核验签名与自身 `build_script()` 一致，再把压缩脚本连同签名经 WG SSH 发给 Peer；Peer 内置公钥独立验签、防降级并自检后原子替换。 | 1. Hub 即使完全失陷也无签名私钥，无法伪造或降级 Peer 脚本；<br>2. 纯走 WG 内网 SSH，Peer 无需公网连通面板；<br>3. 不改 `apps/api/`、`packages/contracts/`、`migrations/`、`agent/khc/`（除 `VERSION` 外）；<br>4. 仍保持 0 守护进程、0 监听端口、平时 0 流量。 | **选 A** |
| **B：Peer 自行 HTTPS 拉取面板 URL** | Hub 下发版本号，Peer 脚本用 `urllib` 直连面板域名下载并验签。 | 内网隔离 Peer、无 DNS 或无法访问边缘域名的节点会失败，且在受限脚本内引入公网主动出站链路。 | 放弃 |
| **C：Hub 免签名直接覆盖 Peer 脚本** | `khc-host --peer` 新增免签名覆盖动词或放宽 `authorized_keys`。 | Hub 失陷即等价获得所有 Peer 任意 root 代码执行权限，直接击穿 `ADR-0007` 安全初衷。 | 拒绝 |

### 2.2 触发方式对比（已对齐主人方向）

- **选定：面板手动点击「一键升级脚本」+ 抽屉内原地 L2 确认**：只由主人显式点击触发，每次升级展示版本变化与安全作用面说明，不打扰日常排障、不对 Peer 做静默后台写操作。
- **不做：打开抽屉自动静默升级**：隐藏写盘副作用，出现异常时排障困难且不符合「谨慎操作 Peer」原则。

---

## 3. 防把 Peer 搞挂的七重安全护栏

1. **严格限定作用面（防断网/断 SSH）**：`self.upgrade` **只允许改动 `/usr/local/sbin/khc-host`**（及同目录 `.bak` 备份与 `/etc/khc-host/config.json` 版本字段），绝不触碰 `sshd`、WireGuard 接口与配置、`authorized_keys`、`sudoers`、系统用户、防火墙或任何业务 systemd 服务；即便升级中途机器断电，也不会导致 Peer 失联。
2. **输入与流式解压双上限（防内存打爆）**：普通动词维持 `MAX_INPUT_BYTES = 64 KiB`；仅 `verb == "self.upgrade"` 放行 `MAX_UPGRADE_INPUT_BYTES = 512 KiB`（当前脚本 gzip+b64 约 72 KiB），Peer 侧 `gzip` 分块流式解压强制上限 `2 MiB`，超限立即中止。
3. **离线 Ed25519 验签（Fail-Closed）**：签名载荷固定 canonical JSON `{"kind":"khc-host-script-v1","sha256":"<64hex>","version":"<semver>"}`；Peer 内置公钥 `RELEASE_PUBKEY_B64` 与 `agent/khc/release_verify.py` 由单测强制同源一致，验签或哈希不符直接拒绝并退出。
4. **严格防降级与幂等重试**：`target < current` 拒绝（`E_DOWNGRADE_FORBIDDEN`，阻断旧版本漏洞脚本重放）；`target == current` 在验签与哈希核对通过后直接幂等返回 `alreadyLatest: true`，不重刷磁盘。
5. **磁盘余量与防软链预检**：核验 `/usr/local/sbin` 为真实目录、目标路径与 `.bak` 均非符号链接，且 `os.statvfs` 可用空间 `≥ 10 MiB`；不足直接返回 `E_DISK_FULL`，原脚本分毫不改。
6. **替换前同目录暂存 + 真机 Python 自检**：写入同目录临时文件 `.khc-host.tmp.<pid>.<rand>`（`0755`、`root:root`、`fsync`），依次在 Peer 本机运行 `python3 -m py_compile <tmp>` 与 `<tmp> --peer version` 子进程自检并核对 `ok == true && data.version == target`；若 Peer Python 环境较老或脚本异常，**在替换现网文件前直接拦截并清理临时文件**。
7. **`.bak` 备份 + POSIX 原子 `os.replace` + 替换后复验自动回滚**：先将现网脚本备份为 `/usr/local/sbin/khc-host.bak`（`fsync`），再 `os.replace` 原子切换并 `fsync` 父目录；切换后立即再跑 `/usr/local/sbin/khc-host --peer version` 复验，若失败立刻将 `.bak` 原子换回并返还 `E_UPGRADE_ROLLED_BACK`。全流程经既有 `host-ops` `call` 写锁与 D1 `audit` 表审计。

---

## 4. 范围、存量过渡与不做

- **存量一次性过渡说明**：首个内置 `self.upgrade` 与 Ed25519 公钥的脚本版本定为 `1.10.0`。对于已在跑 `≤ 1.9.0` 的存量 Peer（旧脚本无 `self.upgrade` 且 `stdin` 硬限 64 KiB），面板根据已读到的 `scriptVersion < 1.10.0` 自动展示「更新命令」，明确提示「本次手动升至 `1.10.0+` 后，后续版本均可面板一键升级」，不展示必然失败的一键按钮；一旦升至 `1.10.0+`（及所有后续新接入 Peer），永久支持面板一键升级。
- **明确不做**：
  - 不在 Peer 安装常驻 Agent 或开放新监听端口；
  - 不做打开抽屉静默升级、不提供跨多台 Peer 批量并发升级；
  - 不修改冻结核心（`apps/api/`、`packages/contracts/`、`migrations/` 零改动，`agent/khc/` 仅允许按发版规则 bump `VERSION`）。

---

## 5. 实施批次（单批 B1 闭环）

### B1：Peer 运维脚本签名打包、七重护栏 `self.upgrade` 与面板一键升级

- **改动范围**：
  - **脚本与自检引擎（`agent/adapters/host_ops/khc_host.py`）**：`SCRIPT_VERSION` 升至 `1.10.0`；内联 `RELEASE_PUBKEY_B64` 与纯标准库 RFC 8032 Ed25519 验签（仅 verify-only）；按动词放宽 `self.upgrade` `stdin` 上限至 `512 KiB`；实现七重护栏 `self_upgrade_verb` 并列入 `PEER_SAFE_WRITE_VERBS`（仅 `--peer` 模式可用，Hub `self` 模式拒绝）。
  - **Hub 适配器与版本（`agent/adapters/host_ops.py`、`agent/khc/util.py`）**：`_dispatch_call` 针对 `self.upgrade` 校验 `signatureEnvelope` 合法性与本机 `build_script()` 哈希/版本一致后封装 `scriptGzB64`，超时预算设为 `30s`；`_interpret_call` 在 `self.upgrade` 场景透传更新结果并将 `< 1.10.0` 旧脚本报错归一为 `E_UPGRADE_UNSUPPORTED`；`VERSION` 由 `0.15.0` → `0.16.0`。
  - **签名与发版脚本（`scripts/`）**：新增 `scripts/sign-khc-host.mjs`（读取 `HostOps().build_script()` 产出并与最近 5 个历史版本签名 carry-over 合并为 `apps/web/public/agent/khc-host-signatures.json`）；接入 `scripts/build-agent-release.sh`、`scripts/carry-over-agent-release.mjs` 与 `scripts/verify-agent-release.mjs`。
  - **前端与文案（`apps/web/`）**：`data/hostOps.ts` 新增 `upgradePeerScript`（以 `cache: 'no-store'` 读取 `/agent/khc-host-signatures.json?v=<expectedVersion>` 并调用 `self.upgrade`）；`PeerOpsPanel.tsx` 在 `scriptVersion >= 1.10.0` 且落后时提供「一键升级脚本」按钮、抽屉内原地 L2 确认卡片及兜底入口，在 `< 1.10.0` 时清晰引导最后一次手动更新；同步 `apps/web/src/i18n/zh.ts`。
  - **文档同步**：更新 `docs/host-ops.md`、`docs/security-boundaries.md`、`agent/adapters/host_ops/README.md`，并在 `docs/engineering/adr/ADR-0007-host-ops-ssh-via-hub.md` 追加 `2026-12-05` 补记。
- **验收标准**：
  - `apps/api/`、`packages/contracts/`、`migrations/` 零改动；
  - 假签名、篡改字节、版本降级、压缩炸弹、磁盘空间不足、软链目标、语法错误或子进程自检失败时，Peer 原脚本 100% 保持完整并给出精确中文错误提示；
  - 合法升级后保留 `.bak` 备份、`/usr/local/sbin/khc-host --peer version` 返回新版本、面板写按钮立即解锁恢复，D1 `audit` 表记录 `verb: "self.upgrade"`；
  - 存量 `< 1.10.0` 与新版 `>= 1.10.0` Peer 抽屉引导准确清晰（抽屉内无 Dialog 弹窗）。
- **必测项**：
  - `agent/tests/test_host_ops.py`：Ed25519 公钥同源一致性、正常升级（含 `.bak` 留存）、同版本幂等、降级拒绝、坏签名/篡改拦截、流式解压超限、软链拒绝、磁盘不足、替换前自检拦截、替换后复验失败自动回滚、`< 1.10.0` 错误码映射；
  - `scripts/test/`：`sign-khc-host.mjs` 与 `verify-agent-release.mjs` 签名生成、carry-over 裁剪及篡改拒签单测；
  - `apps/web/src/apps/host-ops/hostops.smoke.test.tsx`：`< 1.10.0` 手动升级引导态、`>= 1.10.0` L2 原地确认与一键升级成功态、升级失败兜底态单测 + 浅色/深色/390 宽截图与四态说明；
  - `./scripts/verify.sh` 全绿。
- **发版类型与 bump**：类型 P + A + U；**面板 minor bump（`0.51.1` → `0.52.0`）** + **Agent minor bump（`0.15.0` → `0.16.0`）** + `CHANGELOG.md`（合并部署面板后，先将 Hub Agent 升至 `0.16.0`，随后在面板升级 Peer）。

---

## 6. 待拍板项

| # | 事项 | 选项与推荐 |
|---|---|---|
| **P-1** | 面板一键升级二次确认交互 | **A（推荐）**：点击「一键升级脚本」后在 Peer 抽屉内原地展开 L2 确认卡片（明确展示当前版本 → 目标版本，以及「仅替换 `/usr/local/sbin/khc-host`，不触碰 WireGuard/SSH/系统服务」提示，再点「确认升级」执行）<br>B：点击「一键升级脚本」直接发起升级请求，不再二级确认 |
| **P-2** | 手动命令兜底入口可见性 | **A（推荐）**：支持一键升级（`>= 1.10.0`）时主按钮为「一键升级脚本」，旁侧保留次要按钮「手动命令」作为断链/极端故障应急兜底<br>B：支持一键升级时隐藏手动命令，仅当一键升级失败后才展开提示 |
