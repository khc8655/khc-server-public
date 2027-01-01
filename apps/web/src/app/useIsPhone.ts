import { useSyncExternalStore } from 'react';

/** 与 ui.css 的手机断点一致。 */
const PHONE_QUERY = '(max-width: 639px)';

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia?.(PHONE_QUERY);
  media?.addEventListener?.('change', onChange);
  return () => media?.removeEventListener?.('change', onChange);
}

/** 手机顶栏放不下的内容改到内容区渲染；用脚本判断是为了只挂载一份控件。 */
export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribe, () => Boolean(window.matchMedia?.(PHONE_QUERY)?.matches));
}
