# Agent 安装预检与用户模式

> 状态：现行 ｜ 最后核验：2026-12-10 ｜ 关联：agent/install.sh、docs/agent-lifecycle.md
> 范围：install.sh 预检与 user/system 安装模式

## 1. `install.sh --check`

在目标机运行（不安装、不启动、不改系统）：

```bash
./install.sh --check
./install.sh --check --user
```

- 检查 Python ≥3.10、curl、systemctl、wg、caddy、socat、安装目录可写性。
- 输出 `[PASS]/[WARN]/[FAIL]`；WARN 不阻塞，FAIL 退出码 1。
- 只给包管理器安装提示，不自动安装。

## 1.1 Python ≥3.10 硬门槛与多发行版自动探测

Agent 只用 Python 标准库，要求 **≥3.10**（CI 同时验证 Python 3.10 与 3.11）；`--check` 对更低版本直接 FAIL（不是 WARN）。未显式传 `PYTHON=` 时，`install.sh` 会先检查 `python3`，版本不足再依次自动探测 `python3.13 / 3.12 / 3.11 / 3.10`。发行版现状与处置：

| 发行版 | 默认 Python | 处置 |
|---|---|---|
| Ubuntu 22.04 / 24.04 / Debian 12 | 3.10 / 3.11 / 3.12 | 直接一键安装，无额外步骤 |
| CentOS / Rocky / Alma 9 / Debian 11 | 3.9（不达标） | 安装 `python3.11`（或 `3.10+`）后重跑（自动探测，或用 `PYTHON=/usr/bin/python3.11` 指定），或换 Ubuntu 22.04+/Debian 12+ 主机 |

```bash
# 老系统（如 Rocky 9 / Debian 11）加装新版 Python 后重跑示例
sudo dnf install -y python3.11        # 或系统对应源的 python3.10+
./install.sh --check                  # 会自动发现 python3.11，也可用 PYTHON= 显式指定
```

## 2. 验收记录（2026-10-27）

- `scripts/install-preflight-test.sh`：**30 PASS / 0 FAIL**（缺依赖/不可写目录/系统模式非 root）。
- 独立 Peer（Debian 12 LXD）上新建干净账号 `khcuser`：`install.sh --user` 安装到 `~/.local/share/khc-agent`，未使用 sudo；用户模式 Agent 启动后 `/health` 返回版本，纯 Caddy/无 WG 不报错。
- Peer 上 root 安装保留，未改现有 host-ops/端口；用户模式使用独立端口，验收后停止。
- 已知：账号 HOME 下 `.config` 若已被 root 创建，用户模式会报目录不可写；应使用干净账号或修正属主。无 systemd --user 的机器依赖安装脚本的 nohup/crontab 兜底；生产建议 system 模式。
