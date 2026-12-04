// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { isSafeExternalUrl, Link } from './primitives';
import { normalizeResultCards } from '../data/manifestApps';

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: vi.fn() }),
}));

afterEach(() => cleanup());

describe('B1 前端链接安全与 ResultCard 协议白名单', () => {
  it('isSafeExternalUrl 仅放行 http/https，拦截 javascript:/data:/vbscript:', () => {
    expect(isSafeExternalUrl('https://panel.example.com/app')).toBe(true);
    expect(isSafeExternalUrl('http://203.0.113.1:8080')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBe(false);
  });

  it('Link 组件拦截危险外链与非相对内链，渲染为不可点击 span', () => {
    render(
      <div>
        <Link to="javascript:alert(1)" label="危险外链" external />
        <Link to="https://example.com" label="安全外链" external />
        <Link to="//evil.example/phish" label="危险内链" />
      </div>,
    );
    expect(screen.queryByRole('link', { name: /危险外链/ })).toBeNull();
    expect(screen.getByText('危险外链').tagName).toBe('SPAN');
    expect(screen.getByRole('link', { name: /安全外链/ }).getAttribute('href')).toBe(
      'https://example.com',
    );
    expect(screen.queryByRole('link', { name: '危险内链' })).toBeNull();
    expect(screen.getByText('危险内链').tagName).toBe('SPAN');
  });

  it('normalizeResultCards 将非 http(s) 的 kind=url 降级为纯文本', () => {
    const cards = normalizeResultCards(2, [
      { title: '恶意地址', value: 'javascript:alert(1)', kind: 'url' },
      { title: 'Data URL', value: 'data:text/html,<h1>x</h1>', kind: 'url' },
      { title: '正常地址', value: 'https://app.example.com', kind: 'url' },
    ]);
    expect(cards.map((c) => c.kind)).toEqual(['text', 'text', 'url']);
  });
});
