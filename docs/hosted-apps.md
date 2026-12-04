# 托管应用（应用清单 · 面板安装 · 一键发布）

> 状态：现行 ｜ 最后核验：2026-12-04 ｜ 关联：`apps/manifests/`、`apps/web/src/data/manifestApps.ts`、`apps/web/src/apps/caddy/InstallAndPublishDrawer.tsx`

## 1. 是什么

「应用」是装在节点上、以独立 systemd unit 常驻的服务。面板只负责**下发清单 → 执行前置控制面步骤 → 起后台安装/升级任务 → 展示结果**，脚本本身在节点上执行，凭据类数据不进入日志、控制面凭据不进入节点磁盘。

三者分工：

| 层 | 位置 | 职责 |
|---|---|---|
| 仓内清单 | `apps/manifests/<id>/manifest.json`、`apps/manifests/index.json` | 唯一可评审与运行来源（仅支持 `schema=2`）；`scripts/verify-app-manifests.mjs` 校验脚本正文、sha256 与索引一致性，契约单测校验结构；`scripts/sign-app-manifests.mjs` 在 CI 构建期生成 `app-manifests-signatures.json` |
| 控制面注入 | `apps/api/src/lib/builtin-app-manifests.ts` | 只读暴露 `GET /api/v1/app-manifests` 与 `GET /api/v1/app-manifests/:id/secrets`；下发安装/升级/卸载时注入 `manifest` 与 `manifestSignature`（不再读写 D1 `app_manifests` 表） |
| 节点执行器 | `agent/khc/app_manifests.py` | 强制用 `release_verify.py` 内置公钥校验 `manifestSignature`，在 `/run/khc-agent/exec/` 隔离执行脚本、读取 `stdout` `KHC_RESULT=`，提供预检、启停/日志与健康检查 |

清单随仓库代码适配、在 CI 用发布私钥（`AGENT_RELEASE_SIGN_KEY`）生成 Ed25519 签名（`khc-app-manifest-v1`）并随 Worker assets 打包；面板不再提供在线新建、导入、编辑或删除应用清单，生产环境下未通过签名校验的安装/升级/卸载一律 fail-closed 拒绝。

## 2. 清单字段（`schema: 2`）

`appManifestDefinitionV2Schema`（`packages/contracts` `.strict()` 契约，已移除 v1）包含：

- `schema`：固定 `2`。
- `name` / `version`：展示与升级比对；改动版本需同步 `sha256`。
- `runtime`：`{mode: 'root' | 'create', user?, linger?}`。`create` 在节点新建 `khc-app-*` 专用账号运行。
- `params[]`：声明式表单字段（`string` / `integer` / `boolean` / `enum`）。支持 `secret: true`（遮罩与显隐）、`enum` 选项 `requires` 资源提示，以及 `derive`（如 `endpoint:<id>.publicUrl`，表单隐藏并由发布地址自动推导，提交时注入 `values`）。
- `secrets[]` / `hooks` / `sources[]`（v2）：分别声明控制面加密凭据（`app.<id>.<name>` + `allowHosts`）、控制面前置 HTTPS 步骤（`preInstall` / `preUpgrade` / `preUninstall`）与外部下载来源（`pinned` 标识是否固定校验，无固定校验会触发「动态脚本」徽标与保存提醒 `warnings[]`）。
- 规则：`hooks.preUpgrade` / `hooks.preUninstall` 在 Worker 渲染，拿不到节点上的安装值，所以只能引用**有默认值**的 `{{params.*}}`；引用无默认值（含 `derive`）的参数时 `verify-app-manifests.mjs` 直接拒绝。`preInstall` 不受限。
- `endpoints[]`：多端点声明，每个端点定义 `protocol`（`http`/`tcp`）、`port` / `portParam`、`bind`（`loopback`/`any`）与 `publish`（`caddy`/`direct`/`none`）。
- `units[]` / `health` / `requires` / `scripts.upgrade`：声明式 systemd 单元管理、本机健康检查、节点预检门槛与升级脚本。

「设置 → 应用管理」（`?tab=manifests`，支持 `?manifest=<id>` 直达只读详情抽屉）展示内置只读清单与 `v2` / `动态脚本` 徽标；点行打开详情抽屉，分四区展示 **清单摘要**、**凭据**（只写不读，支持设置/替换/删除，预填来自 `hooks` 的 `allowHosts` 建议）、**控制面步骤**（只读 `stage · method · host`）与 **外部来源**（`固定`/`动态`）。

## 3. 安装与能力协商（节点作用域）

安装主入口在**节点 → 应用 → 安装并发布应用**三步向导（选择应用 → 配置与发布 → 安装并发布）：

1. **选择应用与能力协商**：读取「应用管理」中已启用的清单及 `/overview` 回填的 `/state`（已装按 `manifestId`/`instance` 字段定位）。依据节点 `agent.capabilities.appManifest` 检查 schema 与必需特性（如 `schema2`、`units`、`health.http`、`params.enum`、`hookEnv`、`preflight`、`upgrade`），不满足时禁用按钮并提示「去升级」。
2. **声明式参数与发布配置**：按参数定义渲染输入；跳过 `derive` 字段并在提交前由选定发布端点推导赋值；`mode="create"` 新建账号不填密码。发布域名默认预填节点域名（排除关闭 TLS 的站点），对外端口自动避开 Agent 端口与同域名已占端口；对开启 `host-ops` 且非 Tunnel 的节点内联核对 `fw.show`，`bind=any` 端口未放行时给出一键放行提示。
3. **执行与完成**：走 `POST /nodes/:id/apps/app-catalog/manifest_install`（已移除 v1 `recipe_install`），控制面先校验内置清单签名、按需执行 `hooks.preInstall` 再附带 `manifestSignature` 下发 Agent 任务；向导轮询任务进度与日志，结束后逐一发布已勾选 Caddy 的端点并 `apply`，完成页通过 `ResultCardsView` 渲染 `KHC_RESULT.cards`（主链接按钮 + 复制/下载）；错误由 `ManifestErrorAlert` 映射结构化错误码与修复入口（如跳转 `?manifest=<id>` 补凭据）。

### 3.1 脚本里的下载必须自带超时、错误可见与国内镜像支持

清单脚本里的 `curl` 若不配速度下限和总超时，在网络差的机器上会挂死到任务 900 秒上限；而直接用 `-fL` 的 TTY `\r` 进度表在低版本 Agent 中易丢日志、失败时也不一定留清具体原因。所以脚本统一用以下方式下载：

```bash
curl -fsSL --connect-timeout 10 --max-time 300 \
     --speed-limit 16384 --speed-time 20 -o "$TMP" "$URL" 2>"$ERR_FILE"
```

- `--connect-timeout` 管连不上；`--max-time` 管单次总时长；
- `--speed-limit/--speed-time` 管「连着但几乎不动」（连续 20 秒低于 16KB/s 主动放弃），避免无谓等到 900 秒；
- 用 `-fsSL` + 单独捕获 stderr，配合后台每秒采样文件体积、每约 3 秒输出一行 `KHC_PROGRESS=<pct> 已下载 X MB ...`；这样既不刷 `\r` 表格乱码，也能实时看到速率和卡点；
- 下载大体积 GitHub Release 产物时，在清单参数中提供可选 `download_mirror`（代理前缀）与 `http_proxy`（建议标 `secret: true` 防止认证信息进日志），方便境内或受限节点按需填写；
- 下载到 `mktemp` 文件，失败时打印具体 stderr 与**已下载多少字节**并给出排查命令（如更换节点网络、配置代理或镜像前缀），不能只 `exit 1`；
- 固定来源的下载必须显式固定版本号并按内置 SHA256 做 `sha256sum -c`（或等价校验），拒绝自动探测 `/releases/latest`；`download_mirror` 仅接受 `https://` 前缀并禁用 unit 变量中的换行注入。

拉不动 GitHub 的机器可在安装表单填写镜像前缀或节点代理，也可手工把文件放到清单声明的位置。向导对安装任务的等待上限约 920 秒（Agent 脚本超时 900 秒加余量），超时后转为失败并提示查看任务日志。

### 3.2 执行器：慢脚本要边跑边出日志与进度

清单脚本（安装、升级、卸载）走 `Ctx.run_streaming`（`agent/khc/adapters.py`）：子进程输出逐行与 `\r` 进度帧节流回写任务日志，运行中就能看到「下载 / 校验 / 写 unit / 启动」走到哪一步。不得改回 `subprocess.run(capture_output=True)`：整段缓冲会让脚本不退出就一行日志都没有，卡住时看不出卡在哪。超时与取消必须能真的杀掉进程，实现用 `select` 轮询分片读，**不能用会阻塞的 `readline()`**。

执行器还会拦截脚本输出中形如 `KHC_PROGRESS=<1..99>[ 说明]` 的行，自动更新任务进度百分比并把说明文本写入日志，使面板进度条不再一直停在 `1%`；同时在进入流式任务日志与失败 `stdout`/`stderr` 详情前剥离 `KHC_RESULT=` 行，确保脚本生成的密钥与凭据只通过结果卡片 `result.cards` 返回。

### 3.3 实例约定

每个节点每个应用只有一个实例，默认实例 = `manifestId`，前端不传 `instance`。

## 4. 多端点发布（`endpoints[]`）

- `publish: 'caddy'`：向导默认勾选首个 Caddy 端点，其余可自由勾选或改配对外端口；每个已勾端点独立写入一条 `caddy-site`（名称为 `<manifestId>` 或 `<manifestId>-<endpointId>`），任一步失败自动回滚站点配置并保留重发入口。
- `publish: 'direct'` / `'none'`：不创建 Caddy 站点；`bind: 'any'` 的直连/未反代端口在向导第 2 步内联展示宿主防火墙放行状态并支持原地放行 TCP。
- Agent 监听端口与对外发布端口/应用内部端口撞端口时表单即拦截并给出推荐端口。

## 5. 生命周期、日志、升级与卸载

「节点 → 应用 → 已安装的托管应用」卡片统一从 `/overview` 回填的 `/state` 读取 `app-catalog` 状态（不再请求 `recipe_installed`），支持 `stale` / `pending` / `error` 横幅与「未读取」状态提示。点击条目打开 `InstalledAppDrawer`：

- **unit 管理与日志（v2）**：展示各 unit 运行状态，支持启动 / 停止 / 重启（动作后强制刷新 `/overview`）以及**按需展开日志**（点击才请求 `control` logs，支持 `unit` 切换与 `lines` 选择并区分 `stderr`）。
- **任务等待**：升级与卸载任务的等待上限与安装向导一致（约 920 秒）；超时不判失败，抽屉提示「仍在进行，可稍后查看」并提供「继续等待」，进行中禁用生命周期按钮；关闭抽屉后重新打开会自动接回进行中的任务。
- **升级（v2）**：当清单版本号大于节点已装版本且满足能力要求时展示升级按钮，抽屉内行内二次确认（不叠 Dialog），走 `manifest_upgrade` 任务并支持前置 `preUpgrade` 步骤。升级时 Agent 按「本次值 > 安装值 > 清单默认值」合并参数（保存安装值需 Agent ≥ 0.8.1；更早的 Agent 不记得安装值）；Worker 转发请求里的原始 `values`，不预先合并默认值。确认里有折叠区「修改参数（可选）」，每项默认「保持原值」，只提交改动的键；任务失败且错误带 `details.field` 时自动展开并定位该字段。控制面步骤（`preUpgrade` / `preUninstall`）渲染 `{{params.*}}` 时只能拿到清单默认值和本次填写的值，保存清单时会提醒。
- **卸载**：走 `manifest_uninstall`。抽屉内行内 L3 确认（输入应用标识解锁，非默认实例输入实例名；取消在左、卸载在右）；有关联发布站点时列出站点与域名，「同时删除关联的 Caddy 发布站点」**默认不勾选**。若卸载前置步骤返回 `hook_failed` / `hook_extract_failed`，抽屉提供行内确认「跳过控制面步骤并强制卸载」（`skipHooks: true`），确保清理本机残留；卸载脚本仍须把 unit、二进制、状态/缓存清理干净（由 `scripts/manifest-uninstall-test.sh` 离线守门）。

### 卸载必须清干净

卸载脚本 `scripts.uninstall` 要求等于把 install 写下的东西**全部**清掉：停并删除 systemd unit（含 `default.target.wants` 链接）、二进制、登录凭据、数据/状态/缓存目录与 `KHC_APP_HOME` 残留；清完逐项复查，仍有残留就在 `KHC_RESULT` 里点名并 `exit 1`，不谎称「已卸载」。面板创建的系统账号由执行器管理，卸载不删。

契约由 `scripts/manifest-uninstall-test.sh` 守住（已接入 `verify.sh`，离线可重复，不带参数时遍历全部应用）：按应用目录下的 `uninstall-fixture.json` 造出「装过」的现场 → 跑清单下发的 uninstall → 断言逐项清理 → 连跑两次验幂等 → 确认 `keep` 里声明的同目录其它文件没被误删。`systemctl` / `getent` 用桩。fixture 字段（路径均为相对路径，以 `/` 结尾表示目录）：

| 字段 | 含义 |
|---|---|
| `instance` | 可选，默认 `default` |
| `home` / `appHome` / `root` | 相对应用用户家目录 / `KHC_APP_HOME` / `KHC_ROOT` 的路径，卸载后必须消失 |
| `symlinks` | `[[链接, 目标]]`，均相对家目录 |
| `keep` | 相对家目录，卸载后必须仍在 |
| `appHomeEmpty` | 为 `true` 时卸载后 `KHC_APP_HOME` 必须为空 |

**约定**：`root` 模式应用的脚本，所有系统路径都要加 `${KHC_ROOT%/}` 前缀（生产环境为 `/`），这样卸载测试不需要 root。

## 6. 添加一个新应用（5 步，经 PR 随发布签名生效）

以 `apps/manifests/magpie/` 为模板复制一份。**只做自包含应用**：脚本自己下载、自己写 unit、自己起服务。不使用 `hooks`（控制面步骤）、`secrets`（应用凭据）和非固定来源；确实需要对接外部服务时，先单独讨论，不要往清单里加。

1. **建目录**：`apps/manifests/<id>/`（`id` 为小写字母、数字、`-`），放四个文件：`install.sh`、`uninstall.sh`、`manifest.json`、`uninstall-fixture.json`。
2. **写脚本**：
   - 参数从环境变量 `KHC_PARAM_<KEY 大写>` 读取，另有 `KHC_APP_HOME`（可写根目录）、`KHC_INSTANCE`（实例名，默认等于 `id`）。
   - 下载照抄 §3.1 的 curl 写法，固定版本并校验 sha256。
   - 用 user unit 时，unit 名写成 `khc-<id>-${KHC_INSTANCE}.service`；启动一律 `enable` + `restart`（升级会重跑 install 脚本）。
   - 结束时打印一行 `KHC_RESULT={"cards":[...]}`，每张卡片 `{title, value, kind: url|secret|text|command, primary?, copy?}`。
   - `uninstall.sh` 清掉 install 写下的全部东西（见 §5「卸载必须清干净」）。
3. **写 `manifest.json`**：仓库格式 `{"id": "<id>", "enabled": true, "manifest": {...}}`。`manifest` 只需要这些字段：

   | 字段 | 说明 |
   |---|---|
   | `schema` / `name` / `version` | `2` / 显示名 / 每次改脚本都要改版本号 |
   | `runtime` | `{"mode": "create", "user": "khc-app-<id>", "linger": true}`（需要 root 才用 `{"mode": "root"}`） |
   | `params` | 安装表单字段；**每个参数都给 `default`**，端口用 `integer` + `min` / `max` |
   | `units` | `[{"name": "khc-<id>-{{instance}}.service", "scope": "user"}]`，面板据此提供启停与日志 |
   | `health` | `{"type": "tcp", "portParam": "<端口参数>", "graceSec": 60}` 或 `http` |
   | `endpoints` | 要发布的端口：`{"id", "label", "protocol": "http", "portParam", "bind": "loopback", "publish": "caddy"}` |
   | `writes` / `sources` / `requires` | 可写目录 / 下载用到的主机（`pinned: true`）/ 架构、磁盘、命令要求，可选 |

   `scripts` 与 `sha256` 不要手写，下一步自动回填。
4. **本地校验**：

   ```bash
   node scripts/verify-app-manifests.mjs --sync   # 回填 scripts 与 sha256
   ./scripts/manifest-uninstall-test.sh <id>      # 按 uninstall-fixture.json 验证卸载干净
   ./scripts/verify.sh                            # 全量校验
   ```

5. **上线**：
   - 提交代码经 PR 合并 `main` 后，CI 自动使用 `AGENT_RELEASE_SIGN_KEY` 对 `apps/manifests/index.json` 生成 Ed25519 签名并随面板部署生效。
   - 若涉及旧版 Agent 未支持的新清单特性或执行器变更，按 `docs/engineering/release.md` 同步发布 Agent 并在面板触发节点 Agent 升级，然后在「节点 → 应用 → 安装并发布应用」中安装；修改已有应用清单需提高 `version`，已装节点在抽屉内点击「更新 / 重装」。

## 7. 现状与排障

- 仓内内置应用清单与前端实现严格解耦：面板不硬编码任何具体应用名或字段逻辑，全部由清单契约与 Agent 上报能力驱动。
- 发布成功只代表**站点已应用**，不代表证书已签发：Caddy 自动 TLS 证书在首次访问时申请；节点没有域名时无法发布 Caddy 站点，需先到节点设置「接入」配置域名。
- Agent 0.8.0 不记得安装参数：含无默认值参数的应用卸载会报「缺少参数」（升级可在确认里补填）；Agent 0.8.1 起用安装记录里的值，不再需要填写。升级与卸载时 Worker 都转发请求里的原始参数，默认值由 Agent 合并。
- 升级或卸载返回 `param_invalid`（`details.field` 是参数名）：检查 `apps/manifests/<id>/manifest.json` 对应参数是否声明默认值并在发版 PR 中补齐。
