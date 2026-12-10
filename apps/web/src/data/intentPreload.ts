import {
  useCallback,
  useEffect,
  useRef,
  type FocusEvent,
  type PointerEvent,
} from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { Node, NodeProbeItem } from '@khc/contracts';
import { appManifestsQueryOptions } from './appManifests';
import { certificatesQueryOptions } from './certs';
import {
  HUB_PROBE_CACHE_KEY,
  appConfigQueryOptions,
  hubOverviewQueryOptions,
} from './queries';
import { sshKeysQueryOptions } from './sshKeys';
import { tunnelsQueryOptions } from './tunnels';

export const INTENT_PRELOAD_DELAY_MS = 65;
const PROBE_FRESH_SKIP_OVERVIEW_MS = 30_000;

export interface IntentPreloadOptions {
  preloadRoute?: (opts: { href: string }) => Promise<unknown>;
  queryClient?: QueryClient | null;
  /** 允许关闭对节点 `/overview` 的实时探活预取（例如离线或待接入节点）。 */
  allowLiveHubPrefetch?: boolean;
}

function shouldPrefetchLiveHub(
  queryClient: QueryClient,
  hubId: string,
  allowLiveHubPrefetch: boolean | undefined,
): boolean {
  if (allowLiveHubPrefetch === false) return false;
  const probeCache = queryClient.getQueryData<{
    itemsById?: Record<string, NodeProbeItem>;
    at?: number;
  }>(HUB_PROBE_CACHE_KEY);
  const probed = probeCache?.itemsById?.[hubId];
  if (probed) {
    if (!probed.reachable) return false;
    // 首页探活 30s 内新鲜时悬停只预载路由代码，不再重复发 /overview 打一次 Agent /state（#227）
    if (typeof probeCache?.at === 'number' && Date.now() - probeCache.at < PROBE_FRESH_SKIP_OVERVIEW_MS) {
      return false;
    }
    return true;
  }

  const hubs = queryClient.getQueryData<Node[]>(['hubs']);
  const node = hubs?.find((item) => item.id === hubId);
  if (node && (node.status === 'offline' || node.lastSeenAt === null)) {
    return false;
  }
  return true;
}

/**
 * 鼠标悬停 / 键盘聚焦意图预热：
 * 1. 预加载目标路由的懒加载 JS chunk；
 * 2. 对只读且带 staleTime 的安全查询静默 prefetch（缓存新鲜时零请求）。
 */
export function preloadHrefIntent(
  to: string,
  options: IntentPreloadOptions,
): void {
  const trimmed = to.trim();
  if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return;
  }
  const cleanTo = trimmed.split('#')[0] || '/';
  if (options.preloadRoute) {
    void options.preloadRoute({ href: cleanTo }).catch(() => undefined);
  }

  const queryClient = options.queryClient;
  if (!queryClient) return;

  let parsed: URL;
  try {
    parsed = new URL(cleanTo, 'http://khc.local');
  } catch {
    return;
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts[0] === 'hubs' && parts[1]) {
    let hubId: string;
    try {
      hubId = decodeURIComponent(parts[1]);
    } catch {
      return;
    }
    if (parts.length === 2) {
      if (shouldPrefetchLiveHub(queryClient, hubId, options.allowLiveHubPrefetch)) {
        void queryClient.prefetchQuery(hubOverviewQueryOptions(hubId)).catch(() => undefined);
      }
      return;
    }
    const sub = parts[2];
    if (sub === 'sites' || sub === 'services' || sub === 'certs') {
      void import('./sites')
        .then(({ caddyConfigQueryOptions }) => queryClient.prefetchQuery(caddyConfigQueryOptions(hubId)))
        .catch(() => undefined);
      return;
    }
    if (sub === 'wireguard' || sub === 'peers') {
      void import('./wireguard')
        .then(({ wireGuardConfigQueryOptions }) =>
          queryClient.prefetchQuery(wireGuardConfigQueryOptions(hubId)),
        )
        .catch(() => undefined);
      return;
    }
    if (sub === 'forwards') {
      void import('./forwards')
        .then(({ forwardConfigQueryOptions }) =>
          queryClient.prefetchQuery(forwardConfigQueryOptions(hubId)),
        )
        .catch(() => undefined);
      return;
    }
    if (sub === 'apps' && parts[3]) {
      try {
        const app = decodeURIComponent(parts[3]);
        void queryClient.prefetchQuery(appConfigQueryOptions(hubId, app)).catch(() => undefined);
      } catch {
        // 忽略非法 URL 编码
      }
    }
    return;
  }

  if (parsed.pathname === '/settings') {
    const tab = parsed.searchParams.get('tab');
    if (tab === 'certs' || tab === 'system') {
      void queryClient.prefetchQuery(certificatesQueryOptions()).catch(() => undefined);
    } else if (tab === 'keys') {
      void queryClient.prefetchQuery(sshKeysQueryOptions()).catch(() => undefined);
    } else if (tab === 'tunnels') {
      void queryClient.prefetchQuery(tunnelsQueryOptions()).catch(() => undefined);
    } else if (tab === 'manifests' || tab === 'catalog') {
      void queryClient.prefetchQuery(appManifestsQueryOptions()).catch(() => undefined);
    }
  }
}

export interface IntentPreloadHandlers {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onPointerDown: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

/**
 * 65ms 防划过意图触发器：
 * - 鼠标快速扫过或直接点击（pointerDown）会立即取消计时，零多余请求；
 * - 触屏点击（pointerType === 'touch'）不触发悬停预热；
 * - 一次悬停/聚焦内最多触发一次，离开/失焦后重新武装。
 */
export function useIntentPreload(
  onTrigger: () => void,
  delayMs = INTENT_PRELOAD_DELAY_MS,
): IntentPreloadHandlers {
  const triggerRef = useRef(onTrigger);
  triggerRef.current = onTrigger;

  const timerRef = useRef<number | null>(null);
  const triggeredRef = useRef(false);
  const pointerDownRef = useRef(false);
  const pointerResetTimerRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const schedule = useCallback(() => {
    if (triggeredRef.current || timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      triggeredRef.current = true;
      triggerRef.current();
    }, delayMs);
  }, [delayMs]);

  useEffect(() => {
    return () => {
      cancel();
      if (pointerResetTimerRef.current !== null) {
        window.clearTimeout(pointerResetTimerRef.current);
      }
    };
  }, [cancel]);

  const onPointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      schedule();
    },
    [schedule],
  );

  const onPointerLeave = useCallback(() => {
    cancel();
    triggeredRef.current = false;
  }, [cancel]);

  const onPointerDown = useCallback(() => {
    pointerDownRef.current = true;
    cancel();
    if (pointerResetTimerRef.current !== null) {
      window.clearTimeout(pointerResetTimerRef.current);
    }
    pointerResetTimerRef.current = window.setTimeout(() => {
      pointerDownRef.current = false;
      pointerResetTimerRef.current = null;
    }, 0);
  }, [cancel]);

  const onFocus = useCallback(
    (_event: FocusEvent<HTMLElement>) => {
      if (pointerDownRef.current) return;
      schedule();
    },
    [schedule],
  );

  const onBlur = useCallback(() => {
    cancel();
    triggeredRef.current = false;
  }, [cancel]);

  return {
    onPointerEnter,
    onPointerLeave,
    onPointerDown,
    onFocus,
    onBlur,
  };
}
