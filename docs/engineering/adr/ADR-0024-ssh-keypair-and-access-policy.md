# ADR-0024: SSH 密钥对托管与主机 SSH 访问策略

- 状态：已接受
- 日期：2026-12-05
- 决策者：主人
- 关联：`docs/design-v3.md`、`docs/host-ops.md`、`docs/security-boundaries.md`、`migrations/0018_ssh_key_private.sql`

## 背景

此前控制面只支持粘贴 OpenSSH 公钥、节点运维页仅写当前用户 `authorized_keys`，导致三个核心缺口：
1. 面板不能直接生成并托管客户端 SSH 私钥，用户仍需在本地反复 `ssh-keygen` 与保管 `.pem` 文件；
2. 节点未列出 `/etc/passwd` 中真实可登录账号（`root`、`ubuntu`、`debian` 等），Hub 受 systemd `ProtectHome=read-only` 限制也无法写入普通用户 `~/.ssh/authorized_keys`，且云镜像 `/root/.ssh/authorized_keys` 中带 `command=` 提示的陷阱公钥会误导判断；
3. 缺少面板级 `sshd` 密码登录开关（`PasswordAuthentication`），加完公钥后无法一键收口密码登录或应急重开。

## 选项

| 选项 | 做法 | 利 | 弊 |
|---|---|---|---|
| A 不存私钥、只扩账号与 sshd 开关 | 面板生成密钥后仅一次性下载，D1 仍只存公钥 | 控制面零客户端私钥风险 | 换电脑或手机运维找不到原私钥，需重复加删公钥 |
| **B 托管加密私钥 + 账号探测 + `sshd` 防锁死开关（选定）** | `ssh_keys` 增加 `private_key_enc`（`MASTER_ENC_KEY` AES-256-GCM），登录态可按需下载；`khc-host` 探测可登录用户、标记受限公钥、经沙箱逃逸安全落盘并提供 `ssh.set-auth` 三道防锁死开关 | 全链路可在面板闭环完成 | 面板持有已托管密钥的明文导出能力（按主人拍板以主控制面口令登录态边界保护） |

## 决策

1. **全局 SSH 密钥库扩展**：新增 `0018_ssh_key_private.sql` 为 `ssh_keys` 加可空列 `private_key_enc`；`POST /api/v1/ssh-keys/generate` 用 WebCrypto 生成 OpenSSH Ed25519 密钥对并加密入库；`POST /api/v1/ssh-keys` 支持仅公钥、仅私钥（推导公钥）或成对校验导入；`GET /api/v1/ssh-keys/:id/private-key` 在已登录会话下解密下发（`Cache-Control: no-store` + `audit` 记录，列表与错误永不回显私钥）。
2. **账号探测与权限修正**：`khc_host.py`（`1.11.0`）扫描 `/etc/passwd` 返回可登录账号与运维通道账号（`khcops`），写入 `~/.ssh` 时强制 `0700`/`0600` + 目标用户属主；Hub 侧遇 `ProtectHome=read-only` 时复用 `_run_privileged`（`systemd-run`）落盘，不放宽常驻 Agent 沙箱。
3. **受限公钥与 `ssh.set-auth` 防锁死护栏**：识别含 `command=` / `restrict` 前缀的行（不计入可登录公钥计数 `loginKeyCount`）；`ssh.set-auth`（Hub 与 Peer `--peer` 均放行）切换 `PasswordAuthentication` 前校验 `loginKeyCount >= 1`（`E_LOCKOUT`），对 `root` 自动修正 `PermitRootLogin prohibit-password`，写 `00-khc-ssh.conf` 或 `sshd_config` 顶部受管块，经 `sshd -t` + `systemctl reload ssh/sshd` 验证失败即回滚；禁用密码期间禁止删除该登录账号最后一把可用公钥（`E_LAST_KEY`）。

## 影响 / 迁移 / 回滚

- **D1**：新增可空列 `private_key_enc`（向后兼容旧只读行，`hasPrivateKey = false`）。
- **升级**：部署控制面后，Hub 一键升级 Agent（`0.18.0`），Peer 一键升级静态脚本（`1.11.0`）；旧脚本 `< 1.11.0` 仍兼容基础公钥增删，界面温和提示升级。
- **回滚**：移除 `ssh.set-auth` 受管配置块或开启 `PasswordAuthentication` 即可恢复密码登录；D1 加列无需 `DROP COLUMN`。

## 验证

- Worker 单测覆盖 Ed25519 生成与 `parseAndVerifyOpenSshPrivateKey` 往返校验、公私钥校验、D1 AES-GCM 密文落库、`no-store` 与审计。
- Agent 单测覆盖用户扫描、`restricted` 标记、`ssh.set-auth` 写配置/自检/回滚/防锁死护栏与 Peer 白名单。
- 部署后在真实浏览器（`ego-browser`）与测试机验证密钥生成下载、下发及 `ssh -i` 登录闭环。
