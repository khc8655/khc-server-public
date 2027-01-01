import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { QueryClientContext } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { preloadHrefIntent, useIntentPreload } from '../data/intentPreload';
import { iconPaths, type IconName } from './icons';
import { zh } from '../i18n/zh';

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';
export type ControlSize = 'md' | 'sm';

/* ------------------------------------------------------------------ Icon */

export interface IconProps {
  name: IconName;
  size?: 14 | 16 | 20;
}

/** 唯一的图标渲染入口；颜色只继承 currentColor。 */
export function Icon({ name, size = 16 }: IconProps) {
  return (
    <svg
      className="ui-icon"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {iconPaths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/* ---------------------------------------------------------------- Button */

export type ButtonVariant = 'primary' | 'default' | 'ghost' | 'danger' | 'danger-text';

export interface ButtonProps {
  label: string;
  onClick: () => void | Promise<void>;
  variant?: ButtonVariant;
  size?: ControlSize;
  icon?: IconName;
  iconOnly?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  disabled?: boolean;
  disabledReason?: string;
  ariaLabel?: string;
  type?: ButtonHTMLAttributes<HTMLButtonElement>['type'];
  testId?: string;
  /** 通栏按钮（登录、手机底部操作） */
  fullWidth?: boolean;
}

export function Button({
  label,
  onClick,
  variant = 'default',
  size = 'md',
  icon,
  iconOnly = false,
  loading = false,
  loadingLabel,
  disabled = false,
  disabledReason,
  ariaLabel,
  type = 'button',
  testId,
  fullWidth = false,
}: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const isBusy = loading || busy;

  const handleClick = useCallback(() => {
    if (isBusy || disabled) return;
    const result = onClick();
    if (result && typeof (result as Promise<void>).then === 'function') {
      setBusy(true);
      void (result as Promise<void>).then(
        () => {
          if (mounted.current) setBusy(false);
        },
        () => {
          if (mounted.current) setBusy(false);
        },
      );
    }
  }, [disabled, isBusy, onClick]);

  const className = [
    'ui-btn',
    `ui-btn-${variant}`,
    size === 'sm' ? 'ui-btn-sm' : '',
    iconOnly ? 'ui-btn-icon' : '',
    fullWidth ? 'ui-btn-block' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const button = (
    <button
      type={type}
      className={className}
      onClick={handleClick}
      disabled={disabled || isBusy}
      aria-busy={isBusy || undefined}
      aria-label={iconOnly ? (ariaLabel ?? label) : ariaLabel}
      title={disabled && disabledReason ? disabledReason : undefined}
      data-testid={testId}
    >
      {isBusy ? <span className="ui-spin" aria-hidden="true" /> : icon ? <Icon name={icon} size={14} /> : null}
      {iconOnly ? null : <span>{isBusy && loadingLabel ? loadingLabel : label}</span>}
    </button>
  );

  // 禁用按钮不响应指针，原因提示由外层包裹元素承载（title 在禁用按钮上不一定触发）。
  // 包裹结构只取决于 disabledReason 是否存在，避免 disabled 切换导致按钮被重新挂载。
  if (disabledReason) {
    return (
      <span
        className={`ui-btn-wrap${fullWidth ? ' ui-btn-wrap-block' : ''}`}
        title={disabled && !isBusy ? disabledReason : undefined}
      >
        {button}
      </span>
    );
  }

  return button;
}

/* ------------------------------------------------------------------ Link */

export interface LinkProps {
  to: string;
  label?: string;
  external?: boolean;
  muted?: boolean;
  /** 仅供 ui/ 内部导航项使用；pages 只用 label。 */
  className?: string;
  onClick?: () => void;
  children?: ReactNode;
}

/** 仅放行 http(s) 外链，阻断 javascript: / data: / vbscript: 等危险协议。 */
export function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 仅放行站内相对路径（以单 `/` 开头且不含控制字符）。 */
export function isSafeInternalPath(raw: string): boolean {
  return raw.startsWith('/') && !raw.startsWith('//') && !/[\x00-\x1f\x7f]/.test(raw);
}

/** 站内地址的悬停 / 聚焦预热（路由 chunk + 安全查询）；链接与菜单项共用。`to` 为 null 时不做任何事。 */
export function useHrefPreload(to: string | null) {
  const router = useRouter({ warn: false }) as
    | { preloadRoute?: (opts: { href: string }) => Promise<unknown> }
    | null
    | undefined;
  const queryClient = useContext(QueryClientContext) ?? null;
  return useIntentPreload(() => {
    if (to === null || !isSafeInternalPath(to)) return;
    preloadHrefIntent(to, {
      preloadRoute:
        typeof router?.preloadRoute === 'function'
          ? (opts) => router.preloadRoute!(opts)
          : undefined,
      queryClient,
    });
  });
}

/** 内部链接：拦截点击走客户端路由；外链新标签打开并带 ↗。 */
export function Link({
  to,
  label,
  external = false,
  muted = false,
  className,
  onClick,
  children,
}: LinkProps) {
  const router = useRouter({ warn: false }) as
    | { navigate: (opts: { href: string }) => Promise<unknown> }
    | null
    | undefined;
  const safeInternal = !external && isSafeInternalPath(to);
  const intent = useHrefPreload(safeInternal ? to : null);

  if (external) {
    if (!isSafeExternalUrl(to)) {
      return <span className={className ?? 'ui-link'}>{children ?? label}</span>;
    }
    return (
      <a className={className ?? 'ui-link'} href={to} target="_blank" rel="noreferrer noopener">
        {children ?? label}
        <span aria-hidden="true"> ↗</span>
      </a>
    );
  }
  const classes = className ?? (muted ? 'ui-link ui-link-muted' : 'ui-link');
  if (!safeInternal) {
    return <span className={classes}>{children ?? label}</span>;
  }
  return (
    <a
      className={classes}
      href={to}
      onPointerEnter={intent.onPointerEnter}
      onPointerLeave={intent.onPointerLeave}
      onPointerDown={intent.onPointerDown}
      onFocus={intent.onFocus}
      onBlur={intent.onBlur}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onClick?.();
        void router?.navigate({ href: to });
      }}
    >
      {children ?? label}
    </a>
  );
}

/* ------------------------------------------------------- Badge / Dot / Sync */

export interface BadgeProps {
  tone: Tone;
  label: string;
  dot?: boolean;
  pulse?: boolean;
}

const dotToneClass: Record<Tone, string> = {
  ok: 'ui-dot-ok',
  warn: 'ui-dot-warn',
  danger: 'ui-dot-danger',
  info: 'ui-dot-info',
  neutral: 'ui-dot-neutral',
};

export function StatusDot({
  tone,
  pulse = false,
  srLabel,
}: {
  tone: Tone;
  pulse?: boolean;
  srLabel?: string;
}) {
  return (
    <span
      className={`ui-dot ${dotToneClass[tone]}${pulse ? ' ui-dot-pulse' : ''}`}
      role={srLabel ? 'img' : undefined}
      aria-label={srLabel}
      aria-hidden={srLabel ? undefined : true}
    />
  );
}

export function Badge({ tone, label, dot = false, pulse = false }: BadgeProps) {
  return (
    <span className={`ui-badge ui-badge-${tone}`}>
      {dot ? <StatusDot tone={tone} pulse={pulse} /> : null}
      {label}
    </span>
  );
}

export type SyncState = 'synced' | 'pending' | 'queued' | 'failed';

export interface SyncStatusProps {
  state: SyncState;
  rev?: number;
  onRetry?: () => void;
  offlineHint?: string;
  /** 覆盖默认文案（如「有未应用的改动」） */
  label?: string;
}

export function SyncStatus({ state, rev, onRetry, offlineHint, label }: SyncStatusProps) {
  if (state === 'synced') {
    return (
      <span className="ui-sync" aria-live="polite">
        <Icon name="check" size={14} />
        {zh.status.synced}
      </span>
    );
  }
  if (state === 'pending') {
    return (
      <span className="ui-sync ui-sync-pending" aria-live="polite">
        <StatusDot tone="info" pulse />
        {label ?? (rev === undefined ? zh.status.pending : `${zh.status.pending} · ${rev}`)}
      </span>
    );
  }
  if (state === 'queued') {
    return (
      <span className="ui-sync ui-sync-queued" aria-live="polite" title={offlineHint}>
        <Icon name="pause" size={14} />
        {label ?? zh.status.queued}
      </span>
    );
  }
  return (
    <span className="ui-sync ui-sync-failed" aria-live="polite">
      <Icon name="alert" size={14} />
      {zh.status.failed}
      {onRetry ? (
        <button type="button" className="ui-sync-retry" onClick={onRetry}>
          {zh.common.retry}
        </button>
      ) : null}
    </span>
  );
}

/* ------------------------------------------------------------- Tag / Scope */

export function Tag({ label }: { label: string }) {
  return <span className="ui-tag">{label}</span>;
}

export function ScopeChip({ name }: { name: string }) {
  return (
    <span className="ui-scope" title={name}>
      <Icon name="server" size={14} />
      <span className="ui-scope-name">{name}</span>
    </span>
  );
}

/* --------------------------------------------------------------- Truncate */

export type TruncateMode = 'end' | 'middle' | 'none';

export interface TruncateProps {
  text: string;
  mode?: TruncateMode;
  /** 仅用于标题等需要语义化的位置 */
  as?: 'span' | 'div';
  /**
   * 截断时是否允许键盘聚焦看全文。已在可交互元素里（按钮、Tab、可点击的行）时传 false，
   * 避免「按钮套可聚焦元素」；外层获得焦点时由外层提供全文（DS-09）。
   */
  focusable?: boolean;
}

interface TipState {
  x: number;
  y: number;
  text: string;
}

const TIP_GAP = 6;
const TIP_MARGIN = 8;

/** 把提示框限制在视口内：右侧放不下往左推，下方放不下翻到锚点上方（render #9）。 */
export function placeTooltip(
  anchor: { left: number; top: number; bottom: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const maxX = viewport.width - size.width - TIP_MARGIN;
  const x = Math.max(TIP_MARGIN, Math.min(anchor.left, maxX));
  let y = anchor.bottom + TIP_GAP;
  if (y + size.height > viewport.height - TIP_MARGIN) {
    y = Math.max(TIP_MARGIN, anchor.top - size.height - TIP_GAP);
  }
  return { x, y };
}

function isOverflowing(node: HTMLElement | null): boolean {
  if (!node) return false;
  if (node.scrollWidth > node.clientWidth + 1) return true;
  // 中段省略：头部那段被压缩才算截断
  const head = node.querySelector<HTMLElement>('.ui-truncate-head');
  return Boolean(head && head.scrollWidth > head.clientWidth + 1);
}

/**
 * 所有用户数据必须经 Truncate 渲染（ui-spec §4.27）：
 * 真正被截断时，悬停 300ms 或键盘聚焦显示全文；没截断时不进 Tab 序列（DS-09）。复制永远拿到全文。
 */
export function Truncate({ text, mode = 'end', as = 'span', focusable = true }: TruncateProps) {
  const ref = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const timer = useRef<number | null>(null);
  const [tip, setTip] = useState<TipState | null>(null);
  const [overflowed, setOverflowed] = useState(false);

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const show = (delay: number) => {
    clearTimer();
    if (!isOverflowing(ref.current)) return;
    timer.current = window.setTimeout(() => {
      const node = ref.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      setTip({ x: rect.left, y: rect.bottom + TIP_GAP, text });
    }, delay);
  };

  const hide = () => {
    clearTimer();
    setTip(null);
  };

  useEffect(() => () => clearTimer(), []);

  // 是否截断随容器宽度变化，ResizeObserver 不可用（旧浏览器/jsdom）时只测一次。
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || mode === 'none') return;
    const measure = () => setOverflowed(isOverflowing(node));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, mode]);

  // 提示框渲染后再按真实尺寸做边界翻转
  useLayoutEffect(() => {
    const node = tipRef.current;
    const anchor = ref.current;
    if (!tip || !node || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const next = placeTooltip(
      rect,
      { width: node.offsetWidth, height: node.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (next.x !== tip.x || next.y !== tip.y) setTip({ ...tip, ...next });
  }, [tip]);

  const common = {
    ref: (node: HTMLElement | null) => {
      ref.current = node;
    },
    tabIndex: focusable && overflowed ? 0 : undefined,
    onMouseEnter: () => show(300),
    onMouseLeave: hide,
    onFocus: () => show(0),
    onBlur: hide,
    onKeyDown: (event: ReactKeyboardEvent) => {
      // 提示开着时 Esc 只收提示，不冒泡关掉外层浮层
      if (event.key === 'Escape' && tip) {
        event.stopPropagation();
        hide();
      }
    },
  };

  const tooltip =
    tip && typeof document !== 'undefined'
      ? createPortal(
          <span className="ui-tooltip" role="tooltip" ref={tipRef} style={{ top: tip.y, left: tip.x }}>
            {tip.text}
          </span>,
          document.body,
        )
      : null;

  if (mode === 'none') {
    return <span className="ui-truncate-none">{text}</span>;
  }

  if (mode === 'middle' && text.length > 18) {
    const head = text.slice(0, -12);
    const tail = text.slice(-12);
    return (
      <>
        <span className="ui-truncate ui-truncate-middle" {...common}>
          <span className="ui-truncate-head">{head}</span>
          <span className="ui-truncate-tail">{tail}</span>
        </span>
        {tooltip}
      </>
    );
  }

  if (as === 'div') {
    return (
      <>
        <div className="ui-truncate ui-truncate-end" {...common}>
          {text}
        </div>
        {tooltip}
      </>
    );
  }
  return (
    <>
      <span className="ui-truncate ui-truncate-end" {...common}>
        {text}
      </span>
      {tooltip}
    </>
  );
}

/* --------------------------------------------------------------- HelpTip */

export interface HelpTipProps {
  /** 悬停 / 聚焦 / 点击展示的完整说明，替代铺满页面的静态解释文本。 */
  content: string;
  /** 图标按钮无障碍名称（默认「查看说明」）。 */
  label?: string;
}

/**
 * 轻量悬停/点击说明图标（ui-guidelines §8.6）：
 * 桌面 hover / focus 自动弹出提示气泡，移动端或点击可固定展开，Esc 或外部点击收起。
 */
export function HelpTip({ content, label }: HelpTipProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const timer = useRef<number | null>(null);
  const tipId = useId();
  const [pinned, setPinned] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const openTip = (delay: number) => {
    clearTimer();
    const openNow = () => {
      const node = triggerRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      setTip({ x: rect.left, y: rect.bottom + TIP_GAP });
    };
    if (delay <= 0) {
      openNow();
    } else {
      timer.current = window.setTimeout(openNow, delay);
    }
  };

  const closeTip = () => {
    clearTimer();
    setPinned(false);
    setTip(null);
  };

  useEffect(() => () => clearTimer(), []);

  useEffect(() => {
    if (!pinned) return;
    const onDown = (event: MouseEvent) => {
      if (triggerRef.current && event.target instanceof Node && triggerRef.current.contains(event.target)) {
        return;
      }
      closeTip();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeTip();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pinned]);

  useLayoutEffect(() => {
    const node = tipRef.current;
    const anchor = triggerRef.current;
    if (!tip || !node || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const next = placeTooltip(
      rect,
      { width: node.offsetWidth, height: node.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (next.x !== tip.x || next.y !== tip.y) setTip(next);
  }, [tip]);

  if (!content.trim()) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ui-helptip"
        aria-label={label ?? zh.common.help}
        aria-describedby={tip ? tipId : undefined}
        aria-expanded={tip ? true : false}
        onMouseEnter={() => openTip(120)}
        onMouseLeave={() => {
          if (!pinned) closeTip();
        }}
        onFocus={() => openTip(0)}
        onBlur={() => {
          if (!pinned) closeTip();
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (pinned) {
            closeTip();
          } else {
            setPinned(true);
            openTip(0);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && tip) {
            event.stopPropagation();
            closeTip();
          }
        }}
      >
        <Icon name="info" size={14} />
      </button>
      {tip && typeof document !== 'undefined'
        ? createPortal(
            <span
              id={tipId}
              className="ui-tooltip"
              role="tooltip"
              ref={tipRef}
              style={{ top: tip.y, left: tip.x }}
            >
              {content}
            </span>,
            document.body,
          )
        : null}
    </>
  );
}

/* ------------------------------------------------------------------ Spin */

export function Spinner({ size = 14 }: { size?: 14 | 16 }) {
  return <span className="ui-spin" style={{ width: size, height: size }} aria-hidden="true" />;
}

/* --------------------------------------------------------------- Toast ctx */

/**
 * Toast 只用于「成功」反馈（ui-guidelines §8.5 / §8.14）：4 秒自动消失。
 * 失败一律不要传进 toast.show——有上下文就就地 InlineError，没有上下文用 useErrorNotice()
 * 显示持久、可关闭的错误提示。
 */
export interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastApi {
  show: (toast: ToastState) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('ToastProvider missing');
  return api;
}

export function useOptionalToast(): ToastApi | null {
  return useContext(ToastContext);
}

export function ToastContextProvider({
  value,
  children,
}: {
  value: ToastApi;
  children: ReactNode;
}) {
  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

/* --------------------------------------------------------- ErrorNotice ctx */

/**
 * 全局错误提示（S-04）：没有就地位置可放的失败结果（异步回调、跨抽屉动作）用这里。
 * 与 Toast 不同：红色、持久显示、不会自动消失，用户手动关闭或离开当前页面时清除。
 * title 写成一句完整的人话；原始错误（HTTP 码、JSON、英文串）放 detail，默认折叠。
 */
export interface ErrorNotice {
  title: string;
  detail?: string;
}

export interface ErrorNoticeApi {
  show: (notice: ErrorNotice) => void;
  /** 便捷入口：把任意 error 转成 { title, detail }（见 errorNoticeFrom）。 */
  showError: (error: unknown, title: string) => void;
}

const noopErrorNoticeApi: ErrorNoticeApi = {
  show: () => undefined,
  showError: () => undefined,
};

const ErrorNoticeContext = createContext<ErrorNoticeApi | null>(null);

/** 无 Provider（单测里单独渲染组件）时退化为空操作，不抛错。 */
export function useErrorNotice(): ErrorNoticeApi {
  return useContext(ErrorNoticeContext) ?? noopErrorNoticeApi;
}

export function ErrorNoticeContextProvider({
  value,
  children,
}: {
  value: ErrorNoticeApi;
  children: ReactNode;
}) {
  return <ErrorNoticeContext.Provider value={value}>{children}</ErrorNoticeContext.Provider>;
}

function looksLikeRawPayload(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('[{') || trimmed.startsWith('{"') || trimmed.startsWith('[\n');
}

/**
 * 把任意 error 规整成错误提示：
 * - 契约解析失败（ZodError / 原始 JSON）→ detail 首行写「服务端响应格式异常」，原文跟在后面；
 * - 普通 Error → detail 为其 message（与 title 相同则省略）；
 * - 其它值 → 只有 title。
 */
export function errorNoticeFrom(error: unknown, title: string): ErrorNotice {
  if (error instanceof Error) {
    const raw = error.message?.trim() ?? '';
    if (error.name === 'ZodError' || looksLikeRawPayload(raw)) {
      return { title, detail: raw ? `${zh.common.badResponse}\n${raw}` : zh.common.badResponse };
    }
    if (!raw || raw === title) return { title };
    return { title, detail: raw };
  }
  if (typeof error === 'string' && error.trim() && error.trim() !== title) {
    return { title, detail: error.trim() };
  }
  return { title };
}
