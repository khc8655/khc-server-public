// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QrCode } from './secret';

afterEach(() => {
  cleanup();
});

describe('QrCode (#258)', () => {
  it('在固定浅色背景容器中渲染离线 SVG 二维码', () => {
    render(<QrCode value={'[Interface]\nPrivateKey = abc\n'} label="WireGuard 配置二维码" />);
    const img = screen.getByRole('img', { name: 'WireGuard 配置二维码' });
    expect(img.tagName.toLowerCase()).toBe('svg');
    expect(img.closest('.ui-qr-frame')).toBeTruthy();
    expect(img.querySelector('rect')?.getAttribute('fill')).toBe('var(--qr-bg)');
    expect(img.querySelector('path')?.getAttribute('fill')).toBe('var(--qr-fg)');
    expect(img.querySelector('path')?.getAttribute('d')).toBeTruthy();
  });
});
