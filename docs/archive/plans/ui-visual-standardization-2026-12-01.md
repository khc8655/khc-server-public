# 面板 UI 视觉标准化（提案）

> 状态：已实施（PR #196，面板 0.49.1） ｜ 最后核验：2026-12-01 ｜ 关联：docs/ui-redesign/ui-guidelines.md、docs/ui-redesign/page-specs.md、apps/web/src/styles/tokens.css

> 2026-12-01 已拍板：P-1=A / P-2=A / P-3=A，按 B1 → B2 → B3 推进；基于 `main`（`9915d70`，面板 `0.49.0`）与 Stitch 全站 12 屏原型稿（Project `4449020311239204577` / Design System `assets/c0abfaf4bedd4fcfbd67f9ec8a57c0a2`，本地对照稿位于 `.stitch/`），按批次开开发 PR。

---

## 1. 背景与目标

- 现状面板已具备完整的信息架构（全局 3 页 + 节点 5 个一级 Tab + 登录页，统一归类为 A/B/C/D/E/L 六类页面）与交互规范（[ui-guidelines.md](../ui-redesign/ui-guidelines.md)、[page-specs.md](../ui-redesign/page-specs.md)）。
- 近期通过 Stitch 完成了「极简精密控制面」方向的 12 屏设计重塑（`.stitch/DESIGN.md`、`.stitch/metadata.json` 与 `.stitch/designs/01..12`），覆盖登录、全局概览（含深色与 390 宽）、节点列表与创建抽屉、全局设置（域名与 DNS / 证书库）、节点概况、节点应用与站点抽屉、节点网络与 Peer 抽屉、主机运维与节点设置。
- **核心目标**：在不改动路由、功能、数据流、后端契约与轻量约束的前提下，把散落在壳层、卡片、表格、状态带与抽屉中的视觉密度、边框层次、数字对齐与深色对比度收口到统一标准。

---

## 2. UI 规范核对（对应 `.github/ISSUE_TEMPLATE/ui-change.md`）

| 核对项 | 结论 |
|---|---|
| 1. 页面类型归类 | 覆盖既有 A 分诊概览 / B 列表对象 / C 单对象详情 / D 配置表单 / E 运维动作 / L 登录，不新增页面类型 |
| 2. 作用域与路由 | 全局 + 节点层全站样式收敛；`page-specs.md` 路由总表不变 |
| 3. 复用范式 | 严格沿用状态带 / 对象表 / 全页唯一右侧抽屉 / SaveBar / ConfirmAction，不新增第二种交互范式或抽屉内 Dialog |
| 4. 入口 | 保持每页唯一主操作与行点击唯一详情入口，不新增第二入口 |
| 5. 动作清单 | `apps/web/src/registry/actions.ts` 与 L1–L3 确认等级零变更 |
| 6. 使用组件 | 仅复用 `apps/web/src/ui/` 与 `apps/web/src/patterns/` 既有组件，不引入 antd/MUI/Tailwind/图表/图标库 |
| 7. 设计令牌 | 取值仅来自 [tokens.css](../../apps/web/src/styles/tokens.css)，不新增色板与字号（深色对比度微调受 P-3 约束） |
| 8. 新文案 | 术语严格沿用 `ui-guidelines.md` §8.6，不新增自造状态词 |
| 9. 状态覆盖 | 空 / 加载 / 错误 / 离线 / 同步五态保持现有语义与禁用门禁，不做乐观状态伪造 |
| 10. 手机（390px） | 完整支持：沿用覆盖式侧栏抽屉、2×2 KPI、单列卡片与表格转列表行；**明确不采纳** Stitch 移动端稿（`12-mobile-overview`）中的底部 4 项 Tab 栏 |
| 11. 截图计划 | 每个开发批次 PR 均附 1440 浅色、1440 深色、390 宽截图与四态说明 |

---

## 3. 方案对比与推荐

| 方案 | 做法 | 优点 | 缺点与风险 |
|---|---|---|---|
| **A（推荐）：CSS 与轻量壳层分批收口** | 以 `apps/web/src/ui/ui.css` 与少量 `ui/`、`patterns/` 展示结构调整为主，分 3 批对照 Stitch 稿落盘 | 零新依赖、零 Worker/Agent 改动、兼容既有 jsdom 单测、可按批次独立回滚 | 需人工逐屏核对浅/深/390 截图确保无回归 |
| B：按 Stitch Tailwind HTML 重写页面 | 直接将生成的 Tailwind 页面代码迁入 `apps/web/src/` | 像素贴近原型 | 违反 `ui-guidelines.md` §9 轻量约束，引入外部样式依赖且极易破坏现有四态与测试，否决 |
| C：仅调 `tokens.css` 色值不动组件样式 | 只修改颜色/圆角变量 | 改动极小 | 无法解决 HubBar、节点卡三层密度、状态带分隔与抽屉头底层次问题，视觉收敛不足 |

---

## 4. 视觉标准化改动清单（现状 → 目标）

### 4.1 外壳与导航（Sidebar / Topbar / HubBar / LoginShell）

- **左侧栏 `.ui-sidebar`**：统一导航项与节点直达行（`.ui-nav-item`、`.ui-nav-hub`）的左右内距与选中高亮态，强化全局分组与节点列表分隔线节奏，底部控制面在线态（`.ui-sidebar-foot`）对齐细线边框。
- **粘性顶栏 `.ui-topbar`**：统一面包屑（`.ui-crumbs`）、节点上下文 `.ui-task-pill`、`⌘K` 搜索框（`.ui-topbar-search`）、三态主题菜单与用户按钮（`.ui-topbar-user`）为一致的 `--h-control` 基线与边框质感。
- **节点工作区栏 `.ui-hubbar`**：收紧左侧节点身份 + 连接指示胶囊（`.ui-conn-pill`）+ 5 项一级 Tab（`.ui-hubbar-tab`）+ 右侧 10s 快照刷新区（`.ui-hubbar-right`）的单行对齐与激活底线。
- **登录页 `.ui-login-card`**：收整品牌标、控制面单行状态胶囊、标题副标题与单密码表单的纵向节奏。

### 4.2 分诊概览与节点卡片（Overview / HubOverview / HubCard）

- **分诊条 `TodoChips`**：强化浅语义底色 + 细线边框 + 右侧箭头指示的横向可点 chip 形态，空态继续零占位隐藏。
- **摘要条 `.ui-overview-strip` 与 `.ui-kpi-strip`**：统一指标数值 `tabular-nums` 与分母弱化（`.ui-stat-den`），正常态保持中性灰，仅在全离线或临期/异常时按规则上色。
- **节点矩阵卡 `.ui-node-card`**：明确「身份+状态 → 接入方式+地址 → 承载计数」三层内部间距；取消悬停位移，仅保留 `120ms` 边框高亮；线性进度条（`.ui-meter`）统一轨道高度与标签右对齐比例。

### 4.3 对象表、状态带、分段控件与唯一抽屉（Table / StatusBar / Segmented / Drawer）

- **对象表 `.ui-table`**：统一 `--surface-2` 表头、44px 行高、`--fs-mono` 技术列等宽对齐与右侧 `⋯` 菜单视觉重量。
- **主机状态带 `.ui-statusbar`**：统一 6 格等分细线分隔条与右侧描边「诊断」按钮；正常格中性灰，warn/danger 格仅高亮数值与状态指示。
- **分段控件 `.ui-seg`**：明确 `--surface-2` 凹槽轨道与 `--surface` 激活胶囊在浅/深双主题下的对比度。
- **全页唯一抽屉 `.ui-drawer`**：统一全视口 `--scrim` 遮罩、`480px`（`760px` 宽抽屉用于 Peer 运维）固定头部/底部 1px 分隔与 `20px` 正文内距，保持无抽屉内叠 Dialog。

### 4.4 深色模式与 390px 适配

- 核验 `[data-theme="dark"]` 下 `#0A0A0B` 画布与 `#111113` 卡片、`#26262B` 细线边框的边界识别度，以及绿/琥珀/红软底徽标的可读性。
- 390px 严格守住 `documentElement.scrollWidth === 390`、2×2 KPI 栅格、单列节点卡、表格转列表行（≥56px）与全屏抽屉，不增加底部导航栏。

---

## 5. 范围与不做

- **不改核心与后端**：不触碰 `apps/api/`、`packages/contracts/`、`migrations/`、`agent/`；不新增接口或改动 `/nodes/probe`、10s `/snapshot` 节奏。
- **不破轻量原则**：不引入 Tailwind、UI 组件库、图标库或图表库；不添加弹簧动画或超过 `200ms` 的过渡。
- **不改业务行为**：不调整路由、页面归类、动作确认等级（L1–L3）、术语文案与四态降级规则。

---

## 6. 实施批次

| 批次 | 改动范围 | 验收标准 | 必测项 | 发版类型与 bump |
|---|---|---|---|---|
| **B1 壳层与基础组件** | `apps/web/src/styles/tokens.css`（视 P-3）、`apps/web/src/ui/ui.css`（Sidebar / Topbar / HubBar / Card / Table / Segmented / Drawer / LoginShell）、`apps/web/src/ui/shell.tsx`（仅类名/结构微调） | 1440 / 1024 / 390 浅深双色下外壳与基础组件整齐，无横向溢出，不增新字号或色板 | `./scripts/verify.sh`（含 `shell.smoke.test.tsx`、`tableCells.css.test.ts`、`overlays.test.tsx`）+ 浅/深/390 截图 | 类型 U；面板 patch + `CHANGELOG.md` |
| **B2 概览、节点卡片与主机状态带** | `apps/web/src/ui/ui.css`（`.ui-overview-strip` / `.ui-kpi-strip` / `.ui-node-card` / `.ui-statusbar` / `.ui-meter` / `TodoChips`）、按需微调 `apps/web/src/patterns/HubCard.tsx` 与 `TodoChips.tsx` 展示结构 | `/` 与 `/hubs/:id` 口径与密度统一；节点卡无悬停抖动；StatusBar 正常态中性灰；四态完整 | `./scripts/verify.sh`（含 `OverviewPage.test.tsx`、`HubCard.test.tsx`、`hub-overview.smoke.test.tsx`）+ 浅/深/390 截图 + 四态说明 | 类型 U；面板 patch + `CHANGELOG.md` |
| **B3 抽屉细节、深色对比度与规范核验** | 各页抽屉内容区留白与表单对齐（`/hubs`、`/settings`、`/sites`、`/wireguard`、`/ops`、`/hubs/:id/settings`）、全站深色/390 走查、同步 `docs/ui-redesign/ui-guidelines.md` 最后核验日期 | 全站关键页对齐 12 屏目标效果，深色无低对比文本，390px `scrollWidth === 390`，无抽屉叠 Dialog | `./scripts/verify.sh` 全绿 + 全站关键页浅/深/390 截图 + PR 自检清单全勾（按 [testing.md](../engineering/testing.md) §5） | 类型 U；面板 patch + `CHANGELOG.md` |

- 执行顺序：`B1 → B2 → B3` 串行（共享 `ui.css`），一个批次一个 PR；每次合并 `main` 后按 [release.md](../engineering/release.md) §3.3 复核线上入口。

---

## 7. 待拍板项

| # | 事项 | 选项与推荐 |
|---|---|---|
| **P-1** | 批次合并策略 | **A（推荐）**：按 `B1 → B2 → B3` 拆 3 个 PR 依次合并（合并 `main` 即生产部署，回滚粒度细）；B：合并为 1 个纯样式 PR 一次性验收上线 |
| **P-2** | `.stitch/` 设计资产处置 | **A（推荐）**：将 `.stitch/` 加入 `.gitignore` 本地保留作开发对照，不入库以维持仓库轻量；B：移出仓库目录并清理工作区 `.stitch/`；C：精简后纳入 `docs/ui-redesign/examples/` 作为新样例 |
| **P-3** | `tokens.css` 数值边界 | **A（推荐）**：冻结色板数量、语义名与字号阶梯，仅允许微调现有变量的深色边框或弱底对比度；B：完全不改 `tokens.css` 任何数值，100% 仅调整 `ui.css` |
