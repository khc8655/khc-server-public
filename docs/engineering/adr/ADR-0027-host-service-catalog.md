# ADR-0027: 主机运维按服务目录管理（第一期：启停、重启、日志、端口）

- 状态：已接受
- 日期：2026-12-29
- 决策者：主人
- 关联：ADR-0007、`docs/host-ops.md`、`docs/ui-redesign/page-specs.md`

## 背景

主人在真实运维中做不到或很难做到的事：清理云厂商安装的服务、重启看到的进程（包括 Caddy）、升级软件版本、看清某个服务占用了哪些端口。现状（`agent/adapters/host_ops/khc_host.py`、`apps/web/src/apps/host-ops/`）：

- 信息按技术维度分在「服务 / 进程 / 端口」三个分段，进程详情里没有任何服务操作，只有可精简单元的跳转链接。
- `svc.list` 只返回 `running` 与 `failed`。受管服务停掉后从列表消失。
- 写动词只有 `svc.restart`、`svc.reset-failed`，以及限定 12 项白名单的 `svc.disable` / `svc.enable`。没有启动和停止。
- 系统包只支持安装与卸载（`agent/khc/pkg.py`），没有升级。
- 可精简白名单刻意排除了云厂商代理。

主人的要求：保持边界，不展示系统底层服务和进程；我们安装的和常见的有用服务都要能管理。

## 选项

| 选项 | 做法 | 利 | 弊 |
|---|---|---|---|
| A 在现有分段上补按钮 | 进程、端口行各加重启入口 | 改动最小 | 信息仍分散；停掉的服务仍看不到；每处重复判断能不能操作 |
| B 引入 Cockpit / 1Panel 等面板 | 节点装常驻管理服务 | 功能现成 | 常驻高权限服务，违反「不加常驻服务」；多机能力弱或偏应用管理；另一套登录与暴露面 |
| **C 服务目录（选定）** | Agent 端维护「可管理服务」目录，前端以一张服务表为中心 | 边界由目录决定；启停、日志、端口在同一行；只改适配器与页面 | 目录外的服务仍需 SSH；新增常见服务要发版 |

## 决策

### 1. 范围与分期

本 ADR 只决定第一期。第二期（版本显示与升级）、第三期（云厂商组件停用与卸载）放宽的是安装与卸载边界，各自另写 ADR。

### 2. 位置

放在节点「主机」页现有的「服务」分段，作为默认视图。**不新增一级 Tab 或导航层级**（节点一级 Tab 上限为 5）。「进程」「端口」分段保留。

### 3. 服务目录

目录写在 `khc_host.py`（Hub 与 Peer 同源），决定哪些单元展示、能做什么。前端只提供中文名称与说明，不参与判定。只列本机实际存在的单元。

| 分组 | 单元 |
|---|---|
| 面板安装 | `khc-agent`、`khc-*`、`caddy`、`cloudflared` / `cloudflared@*`、`wg-quick@*`、`khc-app-*` 用户的 `--user` 单元 |
| 常见服务 | `docker`、`containerd`、`nginx`、`apache2` / `httpd`、`mysql` / `mariadb`、`postgresql*`、`redis` / `redis-server`、`fail2ban`、`php*-fpm` |
| 异常 | 目录外处于 `failed` 的单元（保持现状：如实显示，不计入待处理） |

系统底层单元（`systemd-*`、`ssh`、`dbus`、网络类等）不进目录。现有「可精简系统服务」视图本期不变。

### 4. 动词

- 新增只读 `svc.catalog`：每项返回单元、分组、运行状态、开机自启状态、内存、监听端口、可执行动作与不可执行原因。端口由监听套接字的 `pid` 经 `/proc/<pid>/cgroup` 归属到单元。
- 新增写动词 `svc.start`、`svc.stop`：**只接受目录内单元**，仅 Hub 本机且 root。`stop` 只停当前运行，不改开机自启。
- `svc.restart`、`svc.logs`、`svc.reset-failed` 的既有接受范围不变。
- **Peer 边界不变**：`svc.start` / `svc.stop` 不进 `PEER_SAFE_WRITE_VERBS`。Peer 只多出只读的 `svc.catalog`，仍可重启。

### 5. 防止把自己锁在外面

判断在 `khc-host` 内执行，前端按返回的原因置灰。

- `khc-agent.service` 永远不能停止。
- Agent 只监听回环时（Tunnel 或本机反代接入），运行中的 `cloudflared*` 与 `caddy` 不能停止。
- 面板在 `svc.stop` 时附带节点接入端口；该端口由目标单元监听时拒绝停止。
- 对上述控制通道单元执行 `restart` 时，经 `systemd-run` 延迟 2 秒执行并先返回响应，避免回包随通道一起中断。
- 停止 `wg-quick@*` 不影响控制通道（控制通道不走 WireGuard），但会断开 Peer：确认框写明后果。

这些护栏防的是误操作，不是面板被攻破。

### 6. 界面

- 一张表：服务、状态、端口、内存、操作。分组用既有分段控件。
- 行操作：启动（L1）、停止（L2）、重启（L2，现有）、日志。
- 行详情进页面唯一右抽屉：状态、开机自启、端口、所属进程、最近日志。
- 进程详情与端口行增加「管理所属服务」，跳到对应服务行（仅目录内单元显示）。
- 旧 Agent 没有 `svc.catalog` 时回落到现有服务列表，并提示升级 Agent。

## 影响 / 迁移 / 回滚

- **改动范围**：`agent/adapters/host_ops.py`、`agent/adapters/host_ops/khc_host.py`、`apps/web/src/apps/host-ops/`、`apps/web/src/pages/HubOpsPage.tsx`、动作注册表与文案。**不改** `apps/api/`、`packages/contracts/`、`migrations/`、`agent/khc/`。
- **版本**：Agent 与面板各升一个 minor。先部署面板，再升级节点 Agent；Peer 需一键升级 `khc-host`。
- **安全**：新增能力是停止与启动目录内服务（Hub 本机）。面板或 Hub 凭据失陷时，攻击者多出停服能力；Peer 侧不变。动作照常进 `audit`。
- **文档**：`docs/host-ops.md` 动词表、`page-specs.md` §2.5。
- **回滚**：回退面板即恢复旧界面；新增动词无持久状态，Agent 可按现有 N-1 回滚。

## 验证

- Agent 单测：目录过滤与不存在单元；停掉的受管单元仍列出；端口归属；`start` / `stop` 拒绝目录外单元、非 root、Peer 模式；三条防自锁规则；控制通道单元延迟重启。
- 前端单测：分组、按原因置灰、旧 Agent 回落、从进程与端口跳转。
- 页面骨架改动附浅色、深色、390 宽截图与四态；`ego-browser` 走通启停与日志。
- 真机：在一台节点上停止、启动、重启 Caddy，核对状态与端口；确认 Agent 与 Tunnel 节点的控制通道单元无法停止。
