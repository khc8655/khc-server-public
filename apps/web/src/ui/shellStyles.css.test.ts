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
  it('表头使用次级浅底与统一细线边界', () => {
    const th = rule('.ui-th {');
    expect(th).toContain('background: var(--surface-2)');
    expect(th).toContain('border-bottom: 1px solid var(--border)');
  });

  it('分段控件具备外框细线与深色激活态区分', () => {
    const seg = rule('\n.ui-seg {');
    expect(seg).toContain('border: 1px solid var(--border)');
    const darkActive = rule("[data-theme='dark'] .ui-seg-item.is-active {");
    expect(darkActive).toContain('background: var(--surface-3)');
    expect(darkActive).toContain('var(--border-strong)');
  });

  it('节点工作区栏激活 Tab 与连接浮层使用语义令牌', () => {
    const tab = rule('.ui-hubbar-tab.is-active {');
    expect(tab).toContain('color: var(--accent)');
    expect(tab).toContain('border-bottom-color: var(--accent)');

    const panel = rule('.ui-conn-panel {');
    expect(panel).toContain('background: var(--surface)');
    expect(panel).toContain('box-shadow: var(--shadow-overlay)');
  });

  it('侧栏底部状态栏带顶部细线分隔', () => {
    const foot = rule('.ui-sidebar-foot {');
    expect(foot).toContain('border-top: 1px solid var(--border)');
  });
});
