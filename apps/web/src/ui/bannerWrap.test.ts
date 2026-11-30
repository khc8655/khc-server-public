import { beforeAll, describe, expect, it } from 'vitest';
import { zh } from '../i18n/zh';

// web 的 tsconfig 不带 node 类型：按字符串动态引入 node:fs，只在 vitest（node）里运行。
const fsModule = 'node:fs';
let css = '';
beforeAll(async () => {
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  css = fs.readFileSync(new URL('./ui.css', import.meta.url), 'utf8');
});

function ruleBody(selector: string): string {
  const index = css.indexOf(selector);
  expect(index, `缺少规则 ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(css.indexOf('{', index) + 1, css.indexOf('}', index));
}

describe('危险 / 警告 Banner 不截断（render #2）', () => {
  it('warn / danger 标题允许换行、禁止省略号', () => {
    const body = ruleBody('.ui-banner-danger .ui-banner-title');
    expect(css).toContain('.ui-banner-warn .ui-banner-title,\n.ui-banner-danger .ui-banner-title');
    expect(body).toMatch(/white-space:\s*normal/);
    expect(body).toMatch(/text-overflow:\s*clip/);
  });

  it('「全部流量走 Hub」风险提示首句就是完整后果', () => {
    const title = zh.wireguard.network.egressAllBanner;
    expect(title).toContain('公网 SSH');
    expect(title).toContain('无法重连');
    expect(title.endsWith('。')).toBe(true);
    expect(zh.wireguard.network.egressAllBannerDesc).toContain('全部流量走 Hub');
  });
});

describe('壳层离线横幅留白与分诊 chip 省略（render #6 / #10）', () => {
  it('离线横幅与页标题之间留白', () => {
    expect(ruleBody('.ui-hub-notice {')).toMatch(/margin-bottom:\s*var\(--s5\)/);
  });

  it('chip 名称可省略、箭头固定在最右', () => {
    const name = ruleBody('.ui-triage-chip > .ui-triage-name {');
    expect(name).toMatch(/min-width:\s*0/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(ruleBody('.ui-triage-chip > .ui-triage-arrow {')).toMatch(/margin-left:\s*auto/);
  });

  it('render #12：窄屏隐藏节点工作区页头的节点 chip、副标题可换行', () => {
    const narrow = css.slice(css.lastIndexOf('@media (max-width: 639px)'));
    expect(narrow).toMatch(/\.ui-hub-content \.ui-page-sub \.ui-scope\s*\{\s*display:\s*none/);
    expect(narrow).toMatch(/\.ui-hub-content \.ui-page-sub\s*\{\s*flex-wrap:\s*wrap/);
  });
});
