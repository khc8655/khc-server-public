import { beforeAll, describe, expect, it } from 'vitest';

// vitest 默认不处理 CSS（`?raw` 会得到空串），直接读源文件；用变量名绕开 web tsconfig 不带 node 类型。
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

describe('双行单元格不贴边（render.md #13）', () => {
  it('含第二行的单元格有上下留白、不锁死行高', () => {
    const block = rule('.ui-td:has(.ui-cell-sub)');
    expect(block).toContain('.ui-td:has(.ui-site-url-sub)');
    expect(block).toContain('padding-block: var(--s2)');
    expect(block).toContain('max-height: none');
    expect(block).toContain('height: var(--h-row)');
  });

  it('第二行为 12px 次要色', () => {
    for (const selector of ['.ui-cell-sub {', '.ui-site-url-sub {']) {
      const block = rule(selector);
      expect(block).toContain('font-size: var(--fs-xs)');
      expect(block).toContain('color: var(--text-2)');
    }
  });
});
