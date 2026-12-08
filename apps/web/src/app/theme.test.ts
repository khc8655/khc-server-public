// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  ACCENT_PRESETS,
  applyAccent,
  applyTheme,
  readAccentPreset,
  useTheme,
} from './theme';

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.accent;
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('theme & accent presets', () => {
  it('默认配色为 tech blue，非法值安全回退为 blue', () => {
    expect(readAccentPreset()).toBe('blue');
    window.localStorage.setItem('khc.accent', 'invalid-preset');
    expect(readAccentPreset()).toBe('blue');
  });

  it('applyAccent 与 applyTheme 将枚举写入 html[data-accent] 与 html[data-theme]', () => {
    for (const preset of ACCENT_PRESETS) {
      applyAccent(preset);
      expect(document.documentElement.dataset.accent).toBe(preset);
    }
    expect(applyTheme('dark')).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('useTheme 持久化四套亮/深配色并响应切换', () => {
    window.localStorage.setItem('khc.theme', 'light');
    window.localStorage.setItem('khc.accent', 'teal');

    const { result } = renderHook(() => useTheme());
    expect(result.current.mode).toBe('light');
    expect(result.current.accent).toBe('teal');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.accent).toBe('teal');

    act(() => {
      result.current.setAccent('zinc');
    });
    expect(document.documentElement.dataset.accent).toBe('zinc');
    expect(window.localStorage.getItem('khc.accent')).toBe('zinc');

    act(() => {
      result.current.setMode('dark');
      result.current.setAccent('indigo');
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.accent).toBe('indigo');
    expect(window.localStorage.getItem('khc.theme')).toBe('dark');
    expect(window.localStorage.getItem('khc.accent')).toBe('indigo');
  });
});
