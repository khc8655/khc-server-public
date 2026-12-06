# ADR-0025: 短期一行引导命令票据与无明文令牌安装流程

- 状态：已接受
- 日期：2026-12-06
- 决策者：主人
- 关联：`docs/design-v3.md`、`docs/agent-lifecycle.md`、`docs/host-ops.md`、`migrations/0019_bootstrap_tickets.sql`

## 背景

此前控制面在 Hub 安装、Peer 主机运维接入、WireGuard 客户端安装/卸载/迁移等场景直接输出大段多行 `sudo bash -c '...'` 或交互式提示粘贴长期 node token：
1. Peer 运维接入命令内联 gzip+base64 `khc-host` 单文件与多组 heredoc，终端粘贴动辄数万字符；
2. Hub 安装命令交互要求粘贴明文 node token，UI 保留「此密钥仅显示一次」提示；而人类运维并无人工读取 node token 的场景（签名校验完全在 Worker↔Agent HMAC 之间自动完成）；
3. 重装系统后恢复闭环不完整：Peer 的 SSH 主机指纹变更与 WireGuard 重装需分步操作，Hub 重装需手工补勾已部署组件包。

## 选项

| 选项 | 做法 | 利 | 弊 |
|---|---|---|---|
| A 继续前端拼接多行命令 + 静态托管明文脚本 | 不改 Worker/D1，只缩写静态脚本 URL | 零后端表变更 | Hub 安装仍带交互 token、WG 客户端含私钥无法静态托管、长串 inline shell 仍易在复制/管道处截断 |
| **B D1 加密短期引导票据 + 静态 `khc-host` 分发（选定）** | 新增 `bootstrap_tickets` / `bootstrap_ticket_parts`，登录后将任意安装/卸载脚本加密暂存 2 小时，输出短 1 行 `curl -fsSL <panel>/api/v1/bootstrap/bt_... \| sudo bash`；Peer 运维脚本改从面板 `/agent/khc-host-<ver>` + `sha256sum` 拉取 | 全面板统一成 1 行命令；node token 直接内嵌、UI 彻底移除明文 token 展示并保留「重置令牌」与系统重装闭环 | 新增短期票据表与公开拉取路由（需严格的速率限制、高熵令牌、分片 AES-GCM 加密与不落审计原文约束） |

## 决策

1. **短期引导票据（`0019_bootstrap_tickets.sql`）**：
   - `POST /api/v1/bootstrap`（需管理员会话）与 `install-command` / `upgrade-command` / `uninstall-command` 共用签发逻辑：用 `wrapPipeSafeScript()`（`main() { ... }; main "$@"` 不缩进 body）保证 `curl | bash` 下 heredoc 先完整解析再执行；
   - 256-bit 随机票据 `bt_<base64url>` 只在 D1 存 SHA-256 哈希与 `MASTER_ENC_KEY` `AES-256-GCM` 密文（超出 48 KB 自动分片存 `bootstrap_ticket_parts`），TTL 2 小时、最多拉取 10 次，`GET /api/v1/bootstrap/:ticket` 无 Cookie 公开拉取（按 IP 限流、`no-store`、审计只记 `ticketId`/`kind`/`usedCount`）；
   - 安装命令直接以 `umask 077` 写入 node token，UI 不再显示或存储明文 token；新增 `POST /api/v1/nodes/:id/agent/rotate-token`（L2 确认）轮换密钥并吊销旧 `agent-install` 票据，同时保留删节点前生成的 `agent-uninstall` 票据。
2. **Peer 与 Hub 重装闭环**：
   - Hub `install-command` 在 `system` 模式下根据节点 D1 `app_configs` 自动补全 `--with-caddy`、`--with-wireguard`（含 `iptables`）、`--with-socat`；
   - 发版脚本产出 `/agent/khc-host-<ver>` 静态脚本及 carry-over；`host-ops`（`1.6.0`）校验 `scriptUrl` + `scriptSha256` 并生成紧凑安装步骤与 `installScript`/`uninstallScript`；
   - Peer 运维面板支持勾选「同时安装 / 恢复该 Peer 的 WireGuard 组网配置」并在 `E_HOSTKEY_CHANGED` / `接入信息` 提供「重新接入」与更新指纹流程。

## 影响 / 迁移 / 回滚

- **D1**：新增迁移 `0019_bootstrap_tickets.sql`（两张新表 `bootstrap_tickets`、`bootstrap_ticket_parts`，不改既有表结构）。
- **版本**：面板 `0.56.0`、Agent `0.19.0`（`wireguard` `1.1.0`、`host-ops` `1.6.0`）。
- **回滚**：前端仍保留完整脚本「查看完整脚本内容」与 `.sh` 下载兜底，Worker 可直接清空或过期清理 `bootstrap_tickets`；Agent 未传 `scriptUrl` 时自动回退内联 gzip+base64。

## 验证

- API 单测：`apps/api/test/bootstrap.test.ts`（分片加解密、10 次限次、真实 `bash` 管道 heredoc 执行、令牌轮换吊销、删节点卸载票据保留）与 `apps/api/test/agent_lifecycle.test.ts`（内嵌 token、自动 `--with-*` 标志）。
- Agent 单测：`test_host_ops.py`、`test_wireguard.py`、`test_kernel.py`、`test_pkg.py` 与 `install-preflight-test.sh`。
- 前端单测与真实浏览器（`ego-browser`）走查：Hub 创建/安装/重置令牌、WireGuard 自动填公网 IP 与 1 行导出、Peer 1 行接入与 `重新接入` 闭环。
