# 前端 UI v3 重构设计方案（单顶栏 + 极简方正 + 方案 C 卡片）

> 状态：已拍板 ｜ 最后核验：2027-01-01 ｜ 关联：`ADR-0030`、`docs/ui-redesign/ui-guidelines.md`、`docs/ui-redesign/page-specs.md`

本文是面向实施 Agent 的**完整设计规格书**，可直接据本文开分支完成全站前端 UI v3 重构（1 个分支、1 个 PR、1 次面板版本 bump）。

> **视觉参考说明**：下方三张参考图由 Stitch 按 v3 方向生成，用于对齐布局结构、留白比例与卡片节奏。**如参考图与本文 §2 的三条最终拍板规则（系统默认字体无特殊字效、全站只留 `20 / 14 / 12` 三档字号、降低红色且禁用红边框/红顶条/红左条）存在冲突，一律以本文文字规格为准。**

---

## 1. 目标、范围与硬约束

### 1.1 目标

彻底放弃现行 5 层后台骨架（`220px` 常驻侧栏 + 顶栏 + 面包屑 + `HubBar` + 页头），重构为简洁、方正、统一卡片语言的 **Linear / Vercel 高对比极简风格**面板：

- 导航从 4～5 层压平为 **1 条 `56px` 顶栏 + 上下文节点切换下拉**；
- 全站所有卡片共用同一套材质（方正 `8px` 圆角、`1px` 中性细边、几乎零阴影，无框套框）；
- 首页节点区采用 **方案 C（3 列纯白微指标卡，无灰底栏）**；
- 主机运维改为 **左轻分组目录 + 右侧三卡**；
- 节点概况改为 **节点身份头 + 非对称 Bento 双卡**。

### 1.2 非目标（严禁越界）

- **不改后端与 Agent**：严禁修改 `apps/api/`、`migrations/`、`packages/contracts/`、`agent/`、`apps/manifests/`。
- **不新增依赖**：不引入任何第三方 UI 库、图标库、图表库或字体包；图标继续只用 `apps/web/src/ui/icons.ts`。
- **不改路由与数据流**：保留全部现有路由及 302 过渡重定向；保留 `useHubProbe`（并发上限 6、30s 复用、最多 3 轮离线复核）、节点 `/overview` 单次聚合请求与 10s 快照机制。
- **不改交互安全边界**：保留「每页唯一右侧抽屉（480px，≤639px 全屏）」「抽屉内禁止弹 Dialog」「L1/L2/L3 确认等级只认 `registry/actions.ts`」「防火墙 60 秒确认横幅」「禁用按钮必给原因」「错误不回显凭据」。

---

## 2. 设计令牌规格（直接重写 `apps/web/src/styles/tokens.css`）

### 2.1 字体与方正感（铁律）

1. **100% 系统默认字体**：macOS 自动苹方（PingFang SC）、Windows 自动微软雅黑（Microsoft YaHei）。全站 CSS 不得声明任何自定义 `font-family`（`tokens.css`、`global.css`、`ui.css` 内若出现 `font-family`，值只能是 `inherit`，与现有 `shellStyles.css.test.ts` 保持一致）。
2. **去掉所有特殊字效**：清除所有 `letter-spacing` 紧缩/拉宽、`text-transform: uppercase`、`font-style: italic`。仅保留 `.num { font-variant-numeric: tabular-nums; }` 用于对齐数字列。
3. **方正圆角体系**：
   - `--r-lg: 8px`（卡片、抽屉、弹窗、待办条）
   - `--r-md: 6px`（按钮、输入框、选择器、菜单、导航激活底）
   - `--r-sm: 4px`（徽标、小标签、节点内标签）
   - `--r-xs: 3px`（复选框、快捷键）
   - `--r-pill: 999px`（仅用于 6–7px 状态圆点与开关轨道）

### 2.2 三档字号体系（铁律）

全站只允许使用 **3 档字号** 和 **2 档字重**（行高统一 `--lh: 1.5`）：

| 档位 | CSS 变量映射 | 取值 | 用途 |
|---|---|---|---|
| 大（标题 / 核心数字） | `--fs-xl`、`--fs-2xl` | `20px` | 页面标题、状态主标题、节点标题、KPI 数值 |
| 中（正文 / 控件） | `--fs-lg`、`--fs-md` | `14px` | 卡片标题、节点名、抽屉/弹窗标题、正文、表格内容、按钮、输入框 |
| 小（辅助 / 标签） | `--fs-sm`、`--fs-xs`、`--fs-mono`、`--fs-2xs` | `12px` | 辅助说明、表头、微指标标签、时间戳、徽标、分组名、等宽信息 |

- 字重只用：`--fw-regular: 400`、`--fw-medium: 400` 或 `600`（合并为视觉上的两档 `400` / `600`）、`--fw-semibold: 600`；禁用 `700` / `bold`。
- 移动端（`≤639px`）输入框如需避免 iOS 自动缩放，可仅在 `@media (max-width: 639px)` 的 `input/select/textarea` 保留 `font-size: 16px` 并在 `ui-guidelines.md` 注明为 iOS 系统兼容例外；桌面端严守 `20 / 14 / 12` 三档。

### 2.3 色板与默认主题（默认曜石黑 `zinc`，显著减少红色）

```css
/* Light (default accent: zinc / 曜石黑) */
--bg: #FAFAFB;
--surface: #FFFFFF;
--surface-2: #F4F4F6;
--surface-3: #ECECEF;
--border: #E8E8EC;
--border-strong: #C8C8D0;
--card-border: #E8E8EC;
--shadow-card: 0 1px 2px rgba(0, 0, 0, 0.03);
--text: #111113;
--text-2: #52525B;
--text-3: #71717A;

--accent: #111113;
--accent-hover: #27272A;
--accent-solid: #111113;
--accent-solid-hover: #27272A;
--accent-soft: #F2F2F5;
--text-on-accent: #FFFFFF;

--ok: #15803D;        --ok-soft: #EEF7F1;
--warn: #A16207;      --warn-soft: #FAF5EB;
--danger: #C43E3E;    --danger-hover: #A63333;
--danger-solid: #C43E3E; --danger-soft: #FBF0F0;
--neutral-soft: #F2F2F5;
```

```css
/* Dark (default accent: zinc / 曜石黑) */
--bg: #09090B;
--surface: #111113;
--surface-2: #18181B;
--surface-3: #222226;
--border: #232329;
--border-strong: #3A3A42;
--card-border: #232329;
--shadow-card: none;
--text: #F4F4F5;
--text-2: #A1A1AA;
--text-3: #8B8B94;

--accent: #F4F4F5;
--accent-hover: #FFFFFF;
--accent-solid: #F4F4F5;
--accent-solid-hover: #E4E4E7;
--accent-soft: #222226;
--text-on-accent: #09090B;

--ok: #4ADE80;        --ok-soft: #10261A;
--warn: #EAB308;      --warn-soft: #2A2110;
--danger: #E06C6C;    --danger-hover: #EA8585;
--danger-solid: #C44545; --danger-soft: #2A1919;
--neutral-soft: #1E1E22;
```

- 保留 `theme.ts` 的 `light / dark / system` 三态切换与既有 `data-accent` 预设（`zinc` 设为默认，`blue / teal / indigo` 保留在菜单中兼容已保存偏好的用户；同步更新 `theme.test.ts` 默认值断言）。
- 卡片边框与阴影全站统一：浅色下 **所有** 顶层卡片（`Card`、待办条、`HubCard`、健康卡、表格卡、折叠卡）都用 `border: 1px solid var(--card-border); border-radius: var(--r-lg); box-shadow: var(--shadow-card);`。白底浮层内嵌卡片（Drawer / Dialog / Card 内 Card）去阴影、保留 `1px solid var(--border)`。

### 2.4 降低红色硬性规则（5 条）

1. **禁止红边框与红粗条**：待办条（`TodoChips`）、异常节点卡（`HubCard`）、状态带异常格（`StatusBar`）一律使用标准中性边框 `1px solid var(--card-border)`，**严禁**红色边框、2px 红顶条或 3px 红左条。
2. **一处异常只标红一处**：例如 `hk-56idc` 应用异常时，卡片右上放 1 个低饱和浅红徽标 `应用异常` 即可，底部微指标数字用中性主色（或仅在未挂徽标时用文字红），禁止「红点 + 红框 + 红顶条 + 红胶囊 + 红数字 + 红状态码」叠加。
3. **非致命提醒不标红**：需重启、证书/节点临期、未开 Swap 等均用中性灰或柔和琥珀（`--warn`），只有明确离线、失败单元、HTTP 异常、校验错误、L2/L3 危险确认才使用 `--danger`。
4. **低饱和红色值**：严格使用浅色 `#C43E3E` / `#FBF0F0`、深色 `#E06C6C` / `#2A1919`。
5. **健康态保持中性**：正常指标、正常节点不铺大面积绿色，绿仅用于 6–7px 状态圆点与表格状态列。

---

## 3. 全新单顶栏壳层规格（`AppShell.tsx` + `ui/shell.tsx`）

### 3.1 桌面端（`≥640px`）

彻底删除常驻 `220px` 左侧 `Sidebar` 与独立 `HubBar`，改为 **全站唯一一条 `56px` 粘顶顶栏**（白底 + `1px solid var(--border)` 底边），内部居中 `max-width: 1120px`（`--content-max: 1120px`），左右内距 `24px`：

- **左区**：品牌小标（`20×20` 方正黑底图标） + `/` + **上下文节点切换下拉**（全局页显示 `全部节点 ⌄`，节点页显示 `[StatusDot] <节点名> ⌄`）。
  - 下拉菜单（`role="menu"`，≤320px 高可滚动）：节点页顶部含 `← 返回全部概览`；下方列出全部节点（状态圆点 + 节点名 + 在线状态，支持快速切换并保持当前节点子路由 `section`）。
- **中左区（单排内联导航 Tab）**：
  - 全局页（`/`、`/hubs`、`/settings`）：`概览` / `节点` / `设置`；
  - 节点页（`/hubs/:id/**`）：`概况` / `应用` / 按需 `网络` / `主机` / `设置`（按需逻辑与现有一致：仅 D1 `summary` 为 `wg` 或有 Peer/转发或当前就在 `/wireguard` 时展示）。
  - 激活态：`var(--text)` + `600` 字重 + 贴合顶栏底边的 `2px solid var(--accent)` 下划线。
- **右区**：
  - 紧凑搜索触发 `搜索 ⌘K`（`--surface-2` 底、`1px var(--border)` 边、`6px` 圆角；窄屏收为放大镜图标按钮）；
  - 节点上下文：`TaskCenter` 任务入口（全局页不渲染）；
  - 主题切换菜单（浅色 / 深色 / 跟随系统 + 主色预设）；
  - 账户菜单（TOTP / 退出全部设备 / 退出登录）。

### 3.2 原 `HubBar` 附属信息迁移

- `useConnectionIndicator()`（连接通道浮层）与 `HubBarRefreshControl()`（`10s 快照 · 刷新状态`）从旧 `HubBar` 迁移到**节点各子页的 `PageHeader` 右侧**（全局外壳通过 `HubChannelsProvider` 注入，避免在节点顶栏里挤入第二排文字）。
- `HubReadOnlyNotice`（离线只读横幅）继续保留在主内容区最上方，全页唯一一条。

### 3.3 移动端（`≤639px`）

- 顶栏左端显示汉堡菜单按钮，点击打开覆盖式导航抽屉（含全局 `概览 / 节点 / 设置`、节点页 `概况 / 应用 / 网络 / 主机 / 设置`、节点直达列表与 `创建节点` 入口）。
- 顶栏内联 Tab 在 `≤639px` 隐藏（收进抽屉），确保 `documentElement.scrollWidth === 390` 无横向滚动。

---

## 4. 三大核心页面规格

### 4.1 全局概览 `/`（`OverviewPage.tsx`、`HubCard.tsx`、`TodoChips.tsx`）

![全局概览 · 方案 C 参考图](./assets/ui-v3-redesign/overview-card-c.png)

> 实施修正：去除参考图中 `1 项需处理` 卡和 `hk-56idc` 卡的红边框/红顶条；全部字号收敛到 `20 / 14 / 12`；红色改用低饱和 `#C43E3E`。

- **状态标题行**（直接落在画布上，**取消 4 张大框 KPI**）：
  - 左：主标题（`20px / 600`）按实况表述，例如：`12 台节点全部在线` / `11 台在线，1 台离线` / `正在探测节点…` / `还没有节点`；
  - 标题下一行（`12px`，`--text-3`）：内联摘要 `应用 7/8 · Peer 4/4 · 转发 4 · 证书 9 张 · 刚刚探测 · 面板 v0.71.0`（0 计数项不显示）；
  - 右：次按钮 `刷新状态`（有节点时显示）；无待办创建入口保持克制或提供 `+ 创建节点` 主按钮（若增加 `+ 创建节点`，须同步更新 `ui-guidelines.md` 中概览页说明）。
- **待办卡 `TodoChips`**：
  - 0 待办时不渲染；
  - 有待办时渲染为 1 张标准中性边框白卡（**无红左条、无红框**）；
  - 标题 `需要处理` + 数量；每项单行可点击：`[小类别标] 节点 · 对象名`（左） + `原因 →`（右）；超过 4 条自动折叠展开。
- **筛选与搜索行**：
  - 左：4 个轻量筛选按钮 `全部 N` / `需关注 N` / `在线 N` / `离线 N`，激活态用主色实底反色字（`--accent-solid` + `--text-on-accent`）；
  - 右：搜索框（`搜索节点、地区、域名...`）+ 轻量链接 `管理节点 →`（去 `/hubs`）。
- **方案 C：3 列纯白微指标卡（`HubCard`）**：
  - 网格：`repeat(3, minmax(0, 1fr))`，间距 `16px`；`640–1023px` 为 2 列，`≤639px` 为 1 列。
  - **严格两段式纯白结构**（去掉灰底栏）：
    - 上段（`padding: 16px`）：
      - 第 1 行：`7px StatusDot` + 节点名（`14px / 600`）+ 右侧地区/厂商纯文字（`12px / --text-3`）；若节点存在异常、临期、离线、待接入或 Agent 可升级，右侧位置改为 **1 个** 紧凑徽标（如 `应用异常`、`12 天到期`、`离线`、`待接入`、`可升级`）。
      - 第 2 行：纯文字等宽风格接入地址（如 `hk.16666.cyou:2053`，Tunnel 节点前缀低调灰字 `Tunnel`；明文 HTTP 或接入证书临期时显示一行 `--warn` 提醒）。
    - 下段（`border-top: 1px solid var(--border)`，`padding: 12px 16px`，**纯白底**）：
      - 左对齐一组「小标签在上（`12px --text-3`）/ 数值在下（`14px 600 tabular-nums`）」的微指标列（按非零渲染：`应用 1/1`、`Peer 1/1`、`转发 2`、`证书 1 张`；临期节点可列 `到期 12 天`）；
      - 全空节点展示中性文字 `仅主机托管`；待接入节点展示 `点击安装 Agent`。
      - **严禁**灰框胶囊、灰底页脚带、红框、红顶条。
      - 单卡异常只保留右上 1 个徽标或对应异常指标着低饱和红（不同时叠多处红）。

### 4.2 主机运维 `/hubs/:id/ops`（`HubOpsPage.tsx`、`StatusBar.tsx`、`apps/host-ops/*`）

![主机运维参考图](./assets/ui-v3-redesign/hub-ops.png)

> 实施修正：字号收敛到 `20 / 14 / 12`；`需重启` 等非致命状态用 `--warn` 柔和琥珀而非亮橙/红；`运行中` 用中性字 + 小绿点或低饱和绿。

- **桌面双栏结构（`≥1024px`）**：`192px` 左轻分组目录（透明铺在画布上，**不套卡片框**）+ 右侧主工作区（`gap: 24px`）。
  - 左目录三组：
    - `运行态`：`服务`（有受管失败单元时右侧显示简洁计数）、`进程`、`端口`
    - `安全`：`防火墙`、`SSH 访问`
    - `维护`：`定时任务`、`系统优化`
    - 细线分隔后：`诊断检查`（仅在检查结果有待处理项时显示计数；点击直接打开现有唯一诊断抽屉 `drawer.kind = 'diag'`）。
  - 窄屏（`≤1023px`）：左目录折为内容区顶部的紧凑单排可横向切换/换行分段，保留完整 7 段 + 诊断按钮。
- **右侧主工作区（统一 3 张方正白卡，纵向 `gap: 16px`）**：
  1. **横向健康状态卡（`StatusBar`）**：
     - 1 张白卡内以 `1px` 竖线分隔 **5 格**（去掉与节点栏重复的 `Agent 连接`）：`CPU`、`内存`、`磁盘`、`服务`、`运行时间`；最右侧同卡内置紧凑刷新按钮。
     - 正常格中性色；异常格仅数值着 `--warn` 或 `--danger`（不铺红/橙整格底色与边框）。
     - 保留点击下钻（点 `CPU`/`内存` 跳 `进程` 并按对应指标排序，低内存无 Swap 点 `内存` 跳 `系统优化`，点 `服务` 跳 `服务`）。
  2. **单一焦点工作区卡（7 个分段统一容器）**：
     - 卡片头（`48px`，`1px` 底边）：左侧放当前分段标题或内联二级文本 Tab（如 `服务` 段的 `我们装的 / 常见服务 / 云厂商组件 / 可精简系统服务`，激活态底部 `2px` 线，**不再套第二排灰底 Segmented**）；右侧放本段搜索与操作按钮（`刷新` / `添加` / `编辑`）。
     - 卡片体：贴边承接对象表（`52px` 行高、`1px` 行分隔线、行点击进唯一右抽屉、行内操作收进 `⋯` 菜单）。
     - `端口` / `防火墙` / `SSH 访问` / `定时任务` / `优化` 全部分段统一套用此卡片头+表体结构；防火墙 60 秒确认横幅与 `allowlist` 影响摘要功能原样保留。
  3. **底部折叠卡**：
     - `近 24 小时日志错误` 与防火墙 `nftables 实况` 统一使用重构后的 `AdvancedSection`（同款方正白卡外壳，收起态单行 `44px` 标题 + 右侧计数）。

### 4.3 节点概况 `/hubs/:id`（`HubOverviewPage.tsx`）

![节点概况参考图](./assets/ui-v3-redesign/hub-overview.png)

> 实施修正：字号收敛到 `20 / 14 / 12`；节点身份头右侧放置迁移来的连接状态指示与 `10s 快照 · 刷新状态`。

- **节点身份头**（直接落在画布上）：
  - 左：`8px StatusDot` + 节点名（`20px / 600`）；下方一行静默元信息（`12px --text-3`）：`域名/Tunnel <host> · 证书剩 N 天 · Agent vX.Y.Z · 厂商 地区`。
  - 右：连接通道指示 + `10s 快照 · 刚刚` + `刷新状态` 按钮。
- **待办卡 `TodoChips`**：有待办时显示（与首页同款中性边框卡，0 待办不占空间）。
- **非对称 Bento 双卡**（桌面 `1.6fr / 1fr`，`gap: 16px`；`≤1023px` 单列堆叠；**删除旧的顶部孤岛 KPI 条**）：
  - **左卡「工作负载」**：
    - 顶部一体化浅底（`--surface-2`）非零计数带：`应用 2/2` | `受管服务 2` | `端口转发 1` | `证书 1 张 · 52 天`（只渲染非零项，按实际数量自然排列）；
    - 下方按分组渲染可点击行（`48px` 高，`1px` 分隔线）：`已发布应用`（右链 `去应用 →`）、`受管服务`（右链 `去主机 →`）、按需 `Peer` 与 `端口转发`（右链 `去网络 →`）。
  - **右卡「主机状态」**：
    - 卡片头：`主机状态` + 右链 `进入主机 →`；
    - 顶部 3 条超细 `4px` 中性进度条（`--text-2` 填充，仅超阈值变 `--warn`/`--danger`）：`CPU`、`内存`、`磁盘`；
    - 下方标准 `KeyValue` 行（`36px` 高，`1px` 细线）：`系统`、`运行时长`、`公网 IPv4`（带复制）、`公网 IPv6`（带复制）、`云厂商`、`位置`、`到期时间`。

---

## 5. 其余页面收口与 `ui.css` 清理

以下页面不重做信息架构，随新壳层、新令牌与统一卡片自动收敛，实施时逐页验证：

- `/hubs`（节点列表）：页头 + 单一卡片承接搜索与对象表，保留创建抽屉与 L3 删除确认。
- `/hubs/:id/sites`（应用）、`/hubs/:id/wireguard`（网络）：统一卡片头 + 贴边表，保留既有深链与抽屉逻辑。
- `/settings`（全局设置）、`/hubs/:id/settings`（节点设置）、`/hubs/:id/apps/:app`（组件详情）：复用统一卡片与 SaveBar，去掉多重嵌套边框。
- `/login`：居中窄卡，方正 `8px` 圆角、`1px` 中性边、默认曜石黑主按钮。
- `apps/web/src/ui/ui.css`：移除旧 `Sidebar`、`HubBar`、双层 `Segmented` 与历史覆盖补丁；确保无冗余重复选择器。

---

## 6. 实施清单与交付步骤（供实施 Agent 按序执行）

1. **分支**：从最新 `main` 拉 `feat/ui-v3-redesign`（1 个分支、1 个 PR）。
2. **令牌与基础**：重写 `apps/web/src/styles/tokens.css`、`apps/web/src/styles/global.css`、`apps/web/src/app/theme.ts`（默认 `zinc`）。
3. **外壳**：重构 `apps/web/src/ui/shell.tsx`、`apps/web/src/app/AppShell.tsx`、`apps/web/src/app/HubChannelsProvider.tsx`（单顶栏 + 节点切换下拉 + 连接指示/刷新迁移）。
4. **共享组件**：统一 `apps/web/src/ui/card.tsx`、`apps/web/src/ui/ui.css`、`apps/web/src/patterns/TodoChips.tsx`、`apps/web/src/patterns/AdvancedSection.tsx`、`apps/web/src/apps/host-ops/StatusBar.tsx`。
5. **三大核心页**：
   - `apps/web/src/pages/OverviewPage.tsx` + `apps/web/src/patterns/HubCard.tsx`（方案 C）；
   - `apps/web/src/pages/HubOpsPage.tsx` + `apps/web/src/apps/host-ops/{OpsSegments,ServiceCatalog,FirewallSegment,PortsSegment,TuneSegment}.tsx`；
   - `apps/web/src/pages/HubOverviewPage.tsx`。
6. **单测更新（预计涉及）**：
   - `apps/web/src/ui/shellStyles.css.test.ts`
   - `apps/web/src/app/shell.smoke.test.tsx`
   - `apps/web/src/app/theme.test.ts`
   - `apps/web/src/patterns/HubCard.test.tsx`
   - `apps/web/src/pages/OverviewPage.test.tsx`
   - `apps/web/src/pages/hub-overview.smoke.test.tsx`
   - `apps/web/src/apps/host-ops/hostops.smoke.test.tsx`
   - `apps/web/src/ui/tableCells.css.test.ts`
7. **文档与版本**：
   - 同 PR 更新现行 `docs/ui-redesign/ui-guidelines.md` 与 `docs/ui-redesign/page-specs.md` 对齐 v3；
   - 面板版本按 `docs/engineering/release.md` bump 为 minor（`package.json` `0.70.3` → `0.71.0`），补 `CHANGELOG.md` 一行条目；**不改 Agent**，不动 `VERSION`；
   - 把本提案 `git mv` 归档至 `docs/archive/plans/`（并按需删除或保留参考图说明）。

---

## 7. 验收门禁

- [ ] `node scripts/docs-lint.mjs --strict` 通过。
- [ ] `./scripts/verify.sh --full` 全部通过（typecheck、vitest、build web、一致性校验）。
- [ ] 静态检查确认无自定义 `font-family`、无多余字号、无红边框/红顶条/红左条。
- [ ] 使用 `ego-browser` 在真实浏览器走通以下链路：首页筛选/搜索/切节点 → 节点概况进各模块 → 主机运维 7 个分段切换 + 抽屉 + 诊断 → 应用/网络/设置抽屉保存与关闭 → 退出登录。
- [ ] PR 附 **浅色 / 深色 / 390px** 截图及 **空 / 加载 / 错误 / 离线** 四态说明；390px 下 `documentElement.scrollWidth === 390`。
