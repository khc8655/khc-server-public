import { useCallback, useEffect, useState } from 'react';
import type { AccentPreset, ThemeMode } from '../ui/shell';

const STORAGE_KEY = 'khc.theme';
const ACCENT_STORAGE_KEY = 'khc.accent';

export const ACCENT_PRESETS: readonly AccentPreset[] = ['blue', 'zinc', 'teal', 'indigo'];

export function readThemeMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  return 'system';
}

export function readAccentPreset(): AccentPreset {
  try {
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (raw === 'blue' || raw === 'zinc' || raw === 'teal' || raw === 'indigo') return raw;
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  return 'blue';
}

export function prefersDark(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  return mode === 'system' ? (prefersDark() ? 'dark' : 'light') : mode;
}

function withTransitionGuard(mutate: (root: HTMLElement) => void) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.add('is-theme-switching');
  mutate(root);
  void root.offsetHeight;
  const clear = () => root.classList.remove('is-theme-switching');
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.requestAnimationFrame(clear));
  } else {
    setTimeout(clear, 0);
  }
}

/** 只设置 data-theme；颜色值全部来自 tokens.css。切换瞬间禁过渡，防止深/浅色互切主按钮闪烁 mid-gray。 */
export function applyTheme(mode: ThemeMode): 'light' | 'dark' {
  const resolved = resolveTheme(mode);
  withTransitionGuard((root) => {
    root.dataset.theme = resolved;
  });
  return resolved;
}

/** 只设置 data-accent；4 套主题色全部来自 tokens.css。 */
export function applyAccent(accent: AccentPreset): AccentPreset {
  withTransitionGuard((root) => {
    root.dataset.accent = accent;
  });
  return accent;
}

export function useTheme() {
  const [mode, setModeState] = useState<ThemeMode>(() =>
    typeof window === 'undefined' ? 'system' : readThemeMode(),
  );
  const [accent, setAccentState] = useState<AccentPreset>(() =>
    typeof window === 'undefined' ? 'blue' : readAccentPreset(),
  );
  const [resolved, setResolved] = useState<'light' | 'dark'>(() =>
    typeof window === 'undefined' ? 'light' : resolveTheme(mode),
  );

  useEffect(() => {
    setResolved(applyTheme(mode));
    try {
      window.localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      /* 忽略写入失败 */
    }
  }, [mode]);

  useEffect(() => {
    applyAccent(accent);
    try {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, accent);
    } catch {
      /* 忽略写入失败 */
    }
  }, [accent]);

  useEffect(() => {
    if (mode !== 'system') return;
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setResolved(applyTheme('system'));
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [mode]);

  const setMode = useCallback((next: ThemeMode) => setModeState(next), []);
  const setAccent = useCallback((next: AccentPreset) => setAccentState(next), []);

  return { mode, resolved, setMode, accent, setAccent };
}
