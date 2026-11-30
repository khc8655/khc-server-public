import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from '@tanstack/react-router';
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
  children?: ReactNode;
}

/** 内部链接：拦截点击走客户端路由；外链新标签打开并带 ↗。 */
export function Link({
  to,
  label,
  external = false,
  muted = false,
  className,
  children,
}: LinkProps) {
  const router = useRouter();
  if (external) {
    return (
      <a className={className ?? 'ui-link'} href={to} target="_blank" rel="noreferrer noopener">
        {children ?? label}
        <span aria-hidden="true"> ↗</span>
      </a>
    );
  }
  const classes = className ?? (muted ? 'ui-link ui-link-muted' : 'ui-link');
  return (
    <a
      className={classes}
      href={to}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void router.navigate({ href: to });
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

export function Badge({ tone, label, dot = false }: BadgeProps) {
  return (
    <span className={`ui-badge ui-badge-${tone}`}>
      {dot ? <StatusDot tone={tone} /> : null}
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

/* ------------------------------------------------------------------ Spin */

export function Spinner({ size = 14 }: { size?: 14 | 16 }) {
  return <span className="ui-spin" style={{ width: size, height: size }} aria-hidden="true" />;
}

/* --------------------------------------------------------------- Toast ctx */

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
