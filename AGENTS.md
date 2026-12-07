# AGENTS.md

所有 Agent 开工前必读。本文只写规则和入口，细节放在链接文档里。

## 1. 项目

- 面板是「服务器运维遥控器 + 配置仓库」，不是监控系统：一个月打开约 10 次，平时零流量。
- 架构：Cloudflare Worker（控制面 + D1）+ React 面板 + 节点上的 Python Agent（按需 HTTPS 调用）。
- 不做：心跳/WebSocket、KV/R2/DO/Cron、插件市场、多用户权限、旧数据迁移。
- 唯一开发仓库是 `origin`（`khc8655/khc-server-public`）。旧仓库 `khc8655/khc-server`、`khc8655/wireguard` 只读，不得作为开发依据。

## 2. 必读

1. `docs/README.md`：现行文档索引，每类信息只有一个权威来源
2. `docs/design-v3.md`：冻结核心、适配器、连接与数据模型
3. `docs/engineering/release.md`：版本规则、发版、回滚
4. `docs/engineering/testing.md`：测试分层与发版类型必测项
5. UI 改动：`docs/ui-redesign/ui-guidelines.md` + `docs/ui-redesign/page-specs.md`，取值只来自 `apps/web/src/styles/tokens.css`

## 3. 红线（违反即退回）

1. **先出方案再动手**：**任何改动（无论大小，含功能、修复、UI、配置与文档）开工前必须先给出方案，经主人明确同意后才允许修改文件或执行写操作**。改安全/鉴权签名边界、核心冻结架构或破坏性数据模型须写简明提案或 ADR；常规改动在对话中出方案获批后一步到位（1 个分支、1 个 PR、1 次版本 bump，不单开提案 PR）。
2. **核心冻结**：Worker 路由、`packages/contracts`、D1 核心表、`agent/khc/` 的改动必须在 PR 里说明必要性。应用相关知识只能放在适配器和应用页面（§6）。
3. **UI 规范**：先归类到六类页面类型，复用既有组件与 `tokens.css`，不新增色板、字号、导航层级或第二种详情入口，抽屉内不弹 Dialog。**仅新增页面或重做页面骨架时附浅色、深色、390 宽截图与四态说明**；常规卡片与字段微调由单测覆盖。凡改了 UI 交互、状态反馈或用户操作路径，交接前必须用 `ego-browser` 在真实浏览器走通用户链路（核对加载态、按钮可用性、空/错态与目标语义），不得只靠 `jsdom` 单测放行。
4. **安全**：不提交凭据；错误响应和日志不回显凭据；写盘走白名单并防符号链接逃逸；私钥 0600；Agent 只允许拉取式升级。
5. **生产**：合并 main 就是生产部署。不在 Cloudflare 侧挂 Git 集成，`workers_dev` 保持 `true`（`release.md` §1）。
6. **测试**：提交前 `./scripts/verify.sh` 通过（默认按改动范围增量执行，`--full` 跑全量）；修 bug 补回归测试。
7. **版本**：同一需求在单个 PR 内按 `release.md` §2 bump 一次版本，不拆半成品批次重复 bump。
8. **文档**：遵守 §5；改了对外契约、路由总表、部署配置或运维步骤，同 PR 更新权威文档；**组件内部字段与局部排版以代码为准，不写进文档双份维护**。
9. **交接**：工作区干净再交接，不留未提交改动；已合入 main 的分支不再继续开发。

## 4. 协作流程

- 需求有歧义先问主人；**所有改动先给出方案并获主人明确同意后**，再从最新 main 拉分支（`feat/`、`fix/`、`docs/`、`chore/`）实施，一个完整需求原则上 **1 个 PR**（仅超大改动按独立可上线单元拆分）。
- 提交前 `./scripts/verify.sh` 通过，开 PR 等 CI 全绿后由主人合并（无需再发 AI 自审评论）。
- 只有跨模块重大架构或安全方案才写 `docs/plans/<主题>-<YYYY-MM-DD>.md` 或 ADR；全部实施后把提案移入 `docs/archive/plans/`。
- 向主人汇报只写结果、风险和需要主人决定的事；签名、凭据检查、CI 门禁等自动步骤正常通过不赘述。

## 5. 文档规则

| 位置 | 类别 | 规则 |
|---|---|---|
| `docs/`（除下面三个目录）、`agent/**/README.md` | 现行 | 必须登记在 `docs/README.md`；只写现在是什么、怎么做 |
| `docs/plans/` | 提案与 backlog | 不登记索引；实施完成或被否决后移入 `docs/archive/plans/` |
| `docs/verification/<日期>/` | 证据 | 写完不再修改；不登记索引；不能作为规范依据 |
| `docs/archive/` | 历史 | `git mv` 移入即归档；不能作为开发依据 |

- **不写历史**：现行文档不记录「怎么走到这里」。演变过程留在 git log、PR、ADR；被取代的内容整段移入 `docs/archive/`。
- **一件事只写一处**，其他文档放链接。易变事实（版本号、迁移编号、secret 名、测试数量）以代码和配置为准，文档只写文件路径。
- **状态块**：标题下一行，≤ 200 字符，格式为 `> 状态：现行 ｜ 最后核验：YYYY-MM-DD ｜ 关联：最多 3 项`。「最后核验」后只写日期。提案的状态写「草案 / 已拍板 / 已实施」。
- **体积上限**：本文件 ≤ 100 行；`docs/README.md` ≤ 80 行；`CHANGELOG.md` ≤ 400 行；其他现行文档 ≤ 400 行（例外列在 `scripts/docs-lint.mjs` 里并注明原因）。CHANGELOG 超限时把最旧的版本段整段移到 `docs/archive/changelog/`。
- **CHANGELOG 格式**见 `CONTRIBUTING.md`：每条一行，只写用户能感知的变化，细节写在 PR 里。
- **决策**：新的重大决策写 ADR（`docs/engineering/adr/`）。ADR 不归档，只改状态。
- `node scripts/docs-lint.mjs` 检查以上规则，已接入 `verify.sh`。

## 6. 核心冻结与扩展点

- 应用分两类：**脚本式应用**只在 `apps/manifests/<id>/` 维护 schema=2 清单（脚本 + 参数 + sha256 + 运行身份），CI 打包 Ed25519 签名，不提供在线编辑、不改核心；**深度集成应用**仍写 `agent/adapters/<app>.py` + `agent/tests/test_<app>.py` + `apps/web/src/apps/<app>/page.tsx`，其 `git diff --stat` 不应出现 `apps/api/`、`migrations/`、`packages/contracts/`、`agent/khc/`。
- 应用清单的**通道**（不是某个应用）：Worker 从只读 `apps/manifests/index.json` 读取，注入与 `manifestSignature` 下发在 `apps/api/`，验签与执行在 `agent/khc/{release_verify,app_manifests}.py`。注入按 `params.manifestId` 字段驱动，路由不得出现 `app === '<应用名>'`。改完清单须跑 `node scripts/verify-app-manifests.mjs --sync` 同步内联脚本、`sha256` 与 `index.json`。
- 新增 API 或表：先改 `packages/contracts`，再改路由、仓库与测试；迁移只新增 `migrations/000N_*.sql`，不改已应用的迁移；同步更新 `docs/design-v3.md`。
- 新增页面：归类页面类型并登记 `page-specs.md`；路由与动作登记到 `registry/routes.ts`、`registry/actions.ts`。
- 编排层例外：`apps/api/src/lib/mode.ts`、`apps/api/src/lib/node-summary.ts`、`apps/api/src/lib/node-overview.ts` 可以引用应用名，只做纯派生（不连节点、不写库、不读 secrets）；路由里不得出现 `app === '<应用名>'` 判断。
- `agent/khc/` 不引用具体应用名；`apps/api/src/lib/diagnostics/` 只保留 7 个核心码，应用问题由适配器 `status().problems` 上报。

## 7. 常用命令

```bash
./scripts/verify.sh                 # 本地增量门禁（按 git diff 运行受影响测试）
./scripts/verify.sh --full          # 本地全量门禁（等价 push main CI）
pnpm dev:api                        # Worker http://127.0.0.1:8787
pnpm dev:web                        # 前端 http://127.0.0.1:5173
python3 -m unittest discover -s agent/tests -t agent
node scripts/docs-lint.mjs          # 文档规则检查
```

## 8. 高频坑

- Cloudflare `fetch()` 访问裸 IP 一律 403 error 1003，IP 直连必须走 `cloudflare:sockets`（`apps/api/src/lib/tcp-fetch.ts`）。
- Cloudflare 代理端口：HTTP 80/8080/8880/2052/2082/2086/2095，HTTPS 443/8443/2053/2083/2087/2096。
- HMAC 签名串 `METHOD|path|ts|nonce|sha256hex(body)`：path 不含 query，GET 的 body hash 用空串。
- 不要用 `pkill -f <含自身命令行的串>`，会杀掉 SSH 会话；按 PID 处理。
- macOS `/tmp` 会被清理，SSH 的 askpass、known_hosts 不要长期放在那里。
- 测试和脚本不依赖 root、不联网（外部 API 用注入的 mock）。
- `agent/khc/`、`agent/adapters/` 下任何文件（包括 README）改动都算 Agent 运行代码，必须 bump `VERSION`。
