import { beforeAll, describe, expect, it } from 'vitest';

let css = '';
beforeAll(async () => {
  const fsModule = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  css = fs.readFileSync(new URL('./ui.css', import.meta.url), 'utf8');
});

function rule(selectorStart: string): string {
  const start = css.indexOf(selectorStart);
  expect(start, `missing rule ${selectorStart}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

describe('B1 壳层与基础组件视觉标准化', () => {
  it('表头与卡片同底，靠统一细线分隔', () => {
    const th = rule('.ui-th {');
    expect(th).toContain('background: transparent');
    expect(th).toContain('border-bottom: 1px solid var(--border)');
  });

  it('分段控件具备外框细线与深色激活态区分', () => {
    const seg = rule('\n.ui-seg {');
    expect(seg).toContain('border: 1px solid var(--border)');
    const darkActive = rule("[data-theme='dark'] .ui-seg-item.is-active {");
    expect(darkActive).toContain('background: var(--surface-3)');
    expect(darkActive).toContain('var(--border-strong)');
  });

  it('单顶栏激活 Tab 用主色下划线，连接浮层使用语义令牌', () => {
    const tab = rule('.ui-topnav-tab.is-active {');
    expect(tab).toContain('color: var(--text)');
    expect(tab).toContain('font-weight: var(--fw-semibold)');
    expect(tab).toContain('border-bottom-color: var(--accent)');

    const panel = rule('.ui-conn-panel {');
    expect(panel).toContain('background: var(--surface)');
    expect(panel).toContain('box-shadow: var(--shadow-overlay)');
  });

  it('旧外壳样式已移除：不再有侧栏、节点子栏、面包屑与旧顶栏', () => {
    expect(css).not.toMatch(/\.ui-(sidebar|hubbar|crumb|topbar)\b/);
  });
});

describe('分层与状态标签', () => {
  it('卡片用独立的描边与阴影令牌，白底容器内恢复描边', () => {
    const card = rule('\n.ui-card {');
    expect(card).toContain('border: 1px solid var(--card-border)');
    expect(card).toContain('box-shadow: var(--shadow-card)');
    expect(rule('.ui-drawer .ui-card,')).toContain('border-color: var(--border)');
  });

  it('状态列徽标按状态着浅色底，其余位置保持纯文字', () => {
    expect(rule('.ui-col-status .ui-badge-ok,')).toContain('background: var(--ok-soft)');
    expect(rule('.ui-col-status .ui-badge-danger,')).toContain('background: var(--danger-soft)');
    expect(rule('\n.ui-badge {')).toContain('background: transparent');
  });
});

describe('B2/B3 概览卡片、状态带与抽屉收口', () => {
  it('节点卡片悬停不位移抖动，待办卡用中性边框、无彩色条', () => {
    const hover = rule('.ui-node-card:hover {');
    expect(hover).not.toContain('translateY');
    expect(hover).toContain('border-color: var(--border-strong)');

    const strip = rule('.ui-triage-strip {');
    expect(strip).toContain('border: 1px solid var(--card-border)');
    expect(strip).not.toContain('border-left');
    expect(css).not.toMatch(/\.ui-triage-chip\[data-tone/);
  });

  it('状态带格使用表面底色与加粗数值，抽屉键值与横幅对齐规范', () => {
    const tile = rule('.ui-statusbar-tile {');
    expect(tile).toContain('background: var(--surface)');
    expect(css).not.toMatch(/\.ui-statusbar-tile\[data-tone='(warn|danger)'\] \{/);
    const tileVal = rule('.ui-statusbar-value {');
    expect(tileVal).toContain('font-weight: var(--fw-semibold)');

    const kvKey = rule('.ui-kv-key {');
    expect(kvKey).toContain('color: var(--text-3)');

    const banner = rule('\n.ui-banner {');
    expect(banner).toContain('border: 1px solid var(--border)');
  });

  it('主色块只覆盖主色相关变量，不覆盖 --bg（#226）', async () => {
    const fsModule = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const tokensCss = fs.readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
    expect(tokensCss).not.toMatch(/:root\[data-accent="(blue|teal|indigo)"\]/);
    for (const accent of ['blue', 'teal', 'indigo']) {
      for (const selector of [
        `:root:not\\(\\[data-theme="dark"\\]\\)\\[data-accent="${accent}"\\]`,
        `\\[data-theme="dark"\\]\\[data-accent="${accent}"\\]`,
      ]) {
        const block = tokensCss.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1];
        expect(block, `${selector}`).toContain('--accent:');
        expect(block).not.toContain('--bg:');
      }
    }
    expect(tokensCss).toContain('--bg: #09090B');
  });

  it('不配置任何自定义字体族（含等宽字体），全部使用浏览器默认字体并继承 code/pre/kbd/samp', async () => {
    const fsModule = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const tokensCss = fs.readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
    const globalCss = fs.readFileSync(new URL('../styles/global.css', import.meta.url), 'utf8');
    expect(tokensCss).not.toMatch(/--font:|--mono:|monospace|JetBrains Mono|SFMono|Segoe UI|PingFang|Noto Sans|Microsoft YaHei/i);
    for (const source of [tokensCss, globalCss, css]) {
      const families = [...source.matchAll(/font-family\s*:\s*([^;]+);/gi)].map((m) => m[1]?.trim());
      expect(families.every((value) => value === 'inherit')).toBe(true);
    }
    expect(globalCss).toMatch(/code,\s*pre,\s*kbd,\s*samp\s*\{\s*font-family:\s*inherit;/);
  });
});
