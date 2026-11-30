import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * DS-01 防回归：apps/web/src 的 tsx/ts 里写出来的 `ui-*` 类名必须在 ui.css / global.css 里有定义，
 * 否则样式会静默丢失（次要文字按正文色、IP 不等宽……）。
 * 只检查字符串字面量里完整出现的类名；`ui-btn-${variant}` 这类拼接前缀不检查。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'apps/web/src');
const uiCss = fs.readFileSync(path.join(SRC, 'ui/ui.css'), 'utf8');
const globalCss = fs.readFileSync(path.join(SRC, 'styles/global.css'), 'utf8');
const tokensCss = fs.readFileSync(path.join(SRC, 'styles/tokens.css'), 'utf8');

/** 只做结构/测试钩子、刻意不带样式的类名。新增前先想想能不能直接不写。 */
const STRUCTURAL_HOOKS = new Set([
  'ui-cmd-group',
  'ui-empty-action',
  'ui-hub-content',
  'ui-list-meta-narrow',
  'ui-secret-agent',
  'ui-secret-qr',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(tsx?|ts)$/.test(entry.name) && !/\.(test|smoke)\./.test(entry.name)) out.push(full);
  }
  return out;
}

/** 去掉注释，避免文档路径（如 ui-polish-u1.md）被当成类名。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function definedClasses(): Set<string> {
  return new Set(Array.from(`${uiCss}\n${globalCss}`.matchAll(/\.(ui-[A-Za-z0-9_-]+)/g), (m) => m[1]!));
}

function usedClasses(): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  for (const file of walk(SRC)) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    for (const literal of src.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*?)\1/g)) {
      for (const token of (literal[2] ?? '').matchAll(/(?<![\w-])(ui-[a-z0-9-]+)(?![\w-]|\$)/g)) {
        const name = token[1]!;
        if (!used.has(name)) used.set(name, new Set());
        used.get(name)!.add(path.relative(SRC, file));
      }
    }
  }
  return used;
}

describe('ui-* 类名必须有样式定义（DS-01）', () => {
  it('扫描到了源码与常用类', () => {
    const used = usedClasses();
    expect(used.size).toBeGreaterThan(100);
    expect(used.has('ui-btn')).toBe(true);
  });

  it('所有 ui-* 类都能在 ui.css / global.css 找到', () => {
    const defined = definedClasses();
    const missing: string[] = [];
    for (const [name, files] of usedClasses()) {
      if (defined.has(name) || STRUCTURAL_HOOKS.has(name)) continue;
      missing.push(`${name} ← ${Array.from(files).slice(0, 3).join(', ')}`);
    }
    expect(missing).toEqual([]);
  });

  it('ui.css 引用的 CSS 变量都在 tokens.css 定义', () => {
    const tokens = new Set(Array.from(tokensCss.matchAll(/(--[A-Za-z0-9-]+)\s*:/g), (m) => m[1]!));
    const local = new Set(Array.from(uiCss.matchAll(/(--[A-Za-z0-9-]+)\s*:/g), (m) => m[1]!));
    const refs = new Set(Array.from(uiCss.matchAll(/var\((--[A-Za-z0-9-]+)/g), (m) => m[1]!));
    // --ui-* 是组件在 style 上注入的局部变量（如表格列宽 --ui-col-w），不属于令牌
    const missing = Array.from(refs).filter(
      (name) => !tokens.has(name) && !local.has(name) && !name.startsWith('--ui-'),
    );
    expect(missing).toEqual([]);
  });
});
