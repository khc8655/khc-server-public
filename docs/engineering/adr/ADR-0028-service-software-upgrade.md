# ADR-0028: 升级节点上的 Caddy 与 cloudflared（服务目录第二期）

- 状态：已接受
- 日期：2026-12-29
- 决策者：主人
- 关联：ADR-0027、`docs/host-ops.md`

## 背景

主人无法在面板上升级 Caddy 和 cloudflared。`agent/khc/pkg.py` 只支持白名单包的安装与卸载。真机现状：Caddy 来自官方 apt 源；手动装的 cloudflared 没有任何 apt 源，系统查不到新版本。

## 选项

| 选项 | 做法 | 利 | 弊 |
|---|---|---|---|
| A 自行下载发布包 | 从 GitHub 下载二进制并校验 | 不依赖软件源 | 要自己维护下载地址、校验与架构判断 |
| **B 走 apt（选定）** | 用已配置的软件源；cloudflared 没有源时经确认添加官方源 | 签名校验由 apt 完成；与系统包状态一致 | 仅支持 Debian 系；添加源会改节点配置 |

## 决策

- 只支持 `caddy.service` 与 `cloudflared[@*].service`。Docker、数据库等不提供升级：升级会重启容器或带来数据风险。
- 实现放在 `khc_host.py`，不改 `agent/khc/pkg.py`。动词：`pkg.status`（只读，不联网）、`pkg.check`（`apt-get update`，用户点击才执行）、`pkg.add-repo`（仅 cloudflared）、`pkg.upgrade`。后三个仅 Hub 本机 root，走长任务。
- 只能升级到 `pkg.status` 给出的候选版本。`apt-get install --only-upgrade`，保留现有配置文件。
- 以下情况不提供升级并说明原因：没有 apt、二进制不属于该软件包或已被替换（例如带插件的自编译 Caddy）、包被 hold。
- **失败恢复**：升级前备份二进制。升级后服务没有恢复运行时，写回旧二进制并重启，结果里写明包管理器记录仍是新版本。备份二进制而不是降级装包，是因为 apt 源不一定保留旧版本。
- **控制通道**：被升级的服务承载面板连接时，重启和检查由脱离 Agent 的 `systemd-run` 单元完成，结果写入状态文件，面板下次读 `pkg.status` 时显示。
- 官方源密钥经 HTTPS 从 `pkg.cloudflare.com` 取得，不固定指纹（该密钥会轮换）。

## 影响 / 迁移 / 回滚

- **改动范围**：`agent/adapters/host_ops*`、`apps/web/src/apps/host-ops/`。不改 Worker 路由、`packages/contracts`、迁移、`agent/khc/` 逻辑。
- **安全**：Hub 凭据失陷时，攻击者多出升级这两个软件、添加 Cloudflare 官方源的能力；不能指定任意包名、版本或源地址。
- **回滚**：回退面板即移除入口。已添加的软件源需在节点上删除 `/etc/apt/sources.list.d/cloudflared.list`。

## 验证

- Agent 单测：支持判定、只能升到候选版本、Peer 与非 root 拒绝、失败写回旧二进制、控制通道走脱离单元。
- 真机：一台测试节点上检查更新、升级 Caddy、为 cloudflared 添加官方源。
