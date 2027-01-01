import { toErrorText } from '../i18n/errors';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { IconName } from './icons';
import { Button, Icon, StatusDot, useHrefPreload, type ButtonVariant, type ControlSize, type Tone } from './primitives';
import { fmt, zh } from '../i18n/zh';
import { isTopLayer, useOverlayLayer } from './overlayStack';

/* ------------------------------------------------------------- FocusTrap */

/** 浮层公共行为（ui-spec §6.3）：Tab 在容器内循环，关闭后焦点归还触发元素。 */
function useFocusTrap<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  open: boolean,
  layer: { current: number },
) {
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    return () => {
      previous?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      // 叠了多层时只有栈顶浮层接管 Tab（DS-03）。
      if (!isTopLayer(layer.current)) return;
      const container = containerRef.current;
      if (!container) return;
      const focusables = container.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !container.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [containerRef, open, layer]);
}


const DEFAULT_OVERLAY_EXIT_MS = 140;

function resolveOverlayExitMs(exitDurationMs?: number): number {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return 0;
  }
  if (exitDurationMs !== undefined) return Math.max(0, exitDurationMs);
  return import.meta.env.MODE === 'test' ? 0 : DEFAULT_OVERLAY_EXIT_MS;
}

/**
 * 保留最近一次非空值，让受控浮层在 `open={Boolean(state)}` 关闭动画期间仍能维持内容帧。
 */
export function usePreservedValue<T>(value: T | null | undefined): T | null {
  const ref = useRef<T | null>(value ?? null);
  if (value !== null && value !== undefined) {
    ref.current = value;
  }
  return value ?? ref.current;
}

function useOverlayPresence(open: boolean, exitDurationMs?: number) {
  const exitMs = resolveOverlayExitMs(exitDurationMs);
  const [closing, setClosing] = useState(false);
  const wasOpenRef = useRef(open);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      setClosing(false);
      return;
    }
    if (!wasOpenRef.current || exitMs <= 0) {
      wasOpenRef.current = false;
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      wasOpenRef.current = false;
      setClosing(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  const isClosing = !open && (closing || (wasOpenRef.current && exitMs > 0));
  return { present: open || isClosing, closing: isClosing, exitMs };
}

/* ------------------------------------------------------------------ Drawer */

export interface DrawerProps {
  open: boolean;
  title: string;
  context?: string;
  dirty?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'default' | 'wide';
  /** 可选退出动画时长（毫秒）；默认生产 140ms、测试环境 0ms。 */
  exitDurationMs?: number;
}

/** 右侧抽屉：宽 480（手机全屏）；脏状态关闭时先确认（ui-spec §4.21 / §5.3）。 */
export function Drawer({
  open,
  title,
  context,
  dirty = false,
  onClose,
  children,
  footer,
  size = 'default',
  exitDurationMs,
}: DrawerProps) {
  const [dirtyNotice, setDirtyNotice] = useState(false);
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const { present, closing, exitMs } = useOverlayPresence(open, exitDurationMs);

  const snapshotRef = useRef({ title, context, size, children, footer });
  if (open) {
    snapshotRef.current = { title, context, size, children, footer };
  }

  useEffect(() => {
    if (!open) setDirtyNotice(false);
  }, [open]);

  const requestClose = useCallback(() => {
    if (dirty) {
      // ui-guidelines §8.3：抽屉内不再叠 Dialog，改为在抽屉内提示未保存修改。
      setDirtyNotice(true);
      return;
    }
    onClose();
  }, [dirty, onClose]);
  // Esc 只关栈顶浮层（DS-03）：抽屉里开着菜单/对话框时，Esc 先关它们。
  const layer = useOverlayLayer(open, requestClose);
  useFocusTrap(panelRef, open, layer);

  useEffect(() => {
    if (!open) return;
    const first = bodyRef.current?.querySelector<HTMLElement>(
      'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])',
    );
    first?.focus();
    // 只在 open 变 true 时聚焦首个输入；父组件重渲染不能把焦点抢回顶部。
  }, [open]);

  if (!present) return null;

  const rendered = open ? { title, context, size, children, footer } : snapshotRef.current;
  const durationStyle =
    closing && exitDurationMs !== undefined
      ? { animationDuration: `${Math.min(exitMs, DEFAULT_OVERLAY_EXIT_MS)}ms` }
      : undefined;

  return createPortal(
    <>
      <div
        className={`ui-scrim${closing ? ' is-closing' : ''}`}
        style={durationStyle}
        onClick={closing ? undefined : requestClose}
        aria-hidden="true"
      />
      <aside
        className={`ui-drawer${closing ? ' is-closing' : ''}`}
        style={durationStyle}
        data-size={rendered.size}
        role={closing ? undefined : 'dialog'}
        aria-modal={closing ? undefined : true}
        aria-labelledby={closing ? undefined : titleId}
        aria-hidden={closing ? true : undefined}
        ref={panelRef}
      >
        <header className="ui-drawer-h">
          <div className="ui-drawer-title-wrap">
            <h2 className="ui-drawer-title" id={titleId}>
              {rendered.title}
            </h2>
            {rendered.context ? <p className="ui-drawer-context">{rendered.context}</p> : null}
          </div>
          <Button
            variant="ghost"
            icon="x"
            iconOnly
            label={zh.common.close}
            onClick={requestClose}
            size="sm"
          />
        </header>
        <div className="ui-drawer-b" ref={bodyRef}>
          {dirtyNotice && !closing ? (
            <div className="ui-drawer-dirty" role="alert">
              <p>{zh.common.discardBody}</p>
              <div className="ui-drawer-dirty-actions">
                <Button label={zh.common.cancel} size="sm" onClick={() => setDirtyNotice(false)} />
                <Button
                  label={zh.common.discardConfirm}
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    setDirtyNotice(false);
                    onClose();
                  }}
                />
              </div>
            </div>
          ) : null}
          {rendered.children}
        </div>
        {rendered.footer ? <footer className="ui-drawer-f">{rendered.footer}</footer> : null}
      </aside>
    </>,
    document.body,
  );
}

/* ------------------------------------------------------------------ Dialog */

export interface DialogProps {
  open: boolean;
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  labelledBy?: string;
  size?: 'default' | 'wide';
  /** 可选退出动画时长（毫秒）；默认生产 140ms、测试环境 0ms。 */
  exitDurationMs?: number;
}

export function Dialog({
  open,
  title,
  children,
  footer,
  onClose,
  labelledBy,
  size = 'default',
  exitDurationMs,
}: DialogProps) {
  const titleId = useId();
  const ref = useRef<HTMLDivElement | null>(null);
  const { present, closing, exitMs } = useOverlayPresence(open, exitDurationMs);

  const snapshotRef = useRef({ title, children, footer, labelledBy, size });
  if (open) {
    snapshotRef.current = { title, children, footer, labelledBy, size };
  }

  const layer = useOverlayLayer(open, onClose);
  useFocusTrap(ref, open, layer);

  useEffect(() => {
    if (!open) return;
    const focusTarget =
      ref.current?.querySelector<HTMLElement>('[data-autofocus]') ??
      ref.current?.querySelector<HTMLElement>('input, button');
    focusTarget?.focus();
    // 只在 open 变 true 时聚焦；避免父组件每次渲染重置光标。
  }, [open]);

  if (!present) return null;

  const rendered = open ? { title, children, footer, labelledBy, size } : snapshotRef.current;
  const durationStyle =
    closing && exitDurationMs !== undefined
      ? { animationDuration: `${Math.min(exitMs, DEFAULT_OVERLAY_EXIT_MS)}ms` }
      : undefined;

  return createPortal(
    <>
      <div
        className={`ui-scrim${closing ? ' is-closing' : ''}`}
        style={durationStyle}
        onClick={closing ? undefined : onClose}
        aria-hidden="true"
      />
      <div
        className={`ui-dialog${closing ? ' is-closing' : ''}`}
        style={durationStyle}
        data-size={rendered.size}
        role={closing ? undefined : 'dialog'}
        aria-modal={closing ? undefined : true}
        aria-labelledby={closing ? undefined : (rendered.labelledBy ?? titleId)}
        aria-hidden={closing ? true : undefined}
        ref={ref}
      >
        <div className="ui-dialog-b">
          <h3 className="ui-dialog-title" id={titleId}>
            {rendered.title}
          </h3>
          <div className="ui-dialog-body">{rendered.children}</div>
        </div>
        <footer className="ui-dialog-f">{rendered.footer}</footer>
      </div>
    </>,
    document.body,
  );
}

/* ----------------------------------------------------------- ConfirmDialog */

export interface ConfirmDialogProps {
  open: boolean;
  level: 'L2' | 'L3';
  title: string;
  body: string;
  confirmLabel: string;
  confirmTone?: 'danger' | 'primary';
  confirmName?: string;
  nameLabel?: string;
  /** 确认框内的额外选项（如“强制结束”勾选）；由调用方提供受控组件 */
  children?: ReactNode;
  /** 确认按钮是否禁用。用于「必须勾选某项才能继续」的场景 ——
   * 光有一个确定按钮不够，用户会习惯性点过去（2026-11-16 U3）。
   */
  confirmDisabled?: boolean;
  size?: 'default' | 'wide';
  onConfirm: () => Promise<void>;
  onCancel: () => void;
  exitDurationMs?: number;
}

/** 唯一允许的对话框用途（ui-spec §4.22）：L3 必须输入对象名才能确认。 */
export function ConfirmDialog({
  open,
  level,
  title,
  body,
  confirmLabel,
  confirmTone = 'danger',
  confirmName,
  nameLabel,
  children,
  confirmDisabled = false,
  size = 'default',
  onConfirm,
  onCancel,
  exitDurationMs,
}: ConfirmDialogProps) {
  const inputId = useId();
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTyped('');
      setError(null);
      setPending(false);
    }
  }, [open]);

  const resolvedNameLabel =
    nameLabel ?? (confirmName ? fmt(zh.common.typeToConfirm, { name: confirmName }) : confirmLabel);
  const matched =
    level === 'L2' ||
    (confirmName !== undefined && typed.trim().toLowerCase() === confirmName.trim().toLowerCase());

  return (
    <Dialog
      open={open}
      title={title}
      size={size}
      onClose={onCancel}
      exitDurationMs={exitDurationMs}
      footer={
        <>
          <Button label={zh.common.cancel} variant="default" onClick={onCancel} />
          <Button
            label={confirmLabel}
            variant={confirmTone}
            disabled={!matched || pending || confirmDisabled}
            disabledReason={level === 'L3' ? resolvedNameLabel : undefined}
            loading={pending}
            onClick={async () => {
              if (!matched) return;
              setPending(true);
              setError(null);
              try {
                await onConfirm();
              } catch (err) {
                setError(toErrorText(err, zh.errors.loadHint));
              } finally {
                setPending(false);
              }
            }}
          />
        </>
      }
    >
      <p className="ui-dialog-text">{body}</p>
      {level === 'L3' ? (
        <div className="ui-dialog-field">
          <label className="ui-field-label" htmlFor={inputId}>
            {resolvedNameLabel}
          </label>
          <input
            id={inputId}
            className="ui-input"
            value={typed}
            placeholder={confirmName}
            autoComplete="off"
            data-autofocus="true"
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      ) : null}
      {children ? <div className="ui-dialog-field">{children}</div> : null}
      {error ? (
        <p className="ui-dialog-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/* -------------------------------------------------------------------- Menu */

export type MenuSwatch = 'blue' | 'zinc' | 'teal' | 'indigo';

const MENU_SWATCH_CLASS: Record<MenuSwatch, string> = {
  blue: 'ui-menu-swatch-blue',
  zinc: 'ui-menu-swatch-zinc',
  teal: 'ui-menu-swatch-teal',
  indigo: 'ui-menu-swatch-indigo',
};

export interface MenuItem {
  id: string;
  label: string;
  icon?: IconName;
  /** 颜色圆点预览（用于主题配色选项）。 */
  swatch?: MenuSwatch;
  /** 状态圆点（节点切换列表）。 */
  dot?: Tone;
  /** 点击后要去的站内地址：悬停或键盘聚焦该项时提前预热。 */
  preloadHref?: string;
  /** 右侧次要文字（如在线状态）。 */
  meta?: string;
  /** 是否显示右侧勾选标记。 */
  checked?: boolean;
  /** 分组标题（渲染在当前项上方，位于分隔线之后）。 */
  sectionLabel?: string;
  danger?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  /** 在危险类操作前插入分隔线（ui-spec §4.23 顺序） */
  separatorBefore?: boolean;
}

export interface MenuProps {
  open: boolean;
  /** 触发菜单的锚点；菜单经 portal 渲染并按锚点定位，避免被表格单元格裁切。 */
  anchor: HTMLElement | null;
  items: MenuItem[];
  onSelect: (id: string) => void;
  onClose: () => void;
  align?: 'left' | 'right';
}

function MenuItemButton({
  item,
  autoFocusing,
  onSelect,
}: {
  item: MenuItem;
  /** 菜单打开时自动聚焦首项不代表用户意图，不触发预热。 */
  autoFocusing: { current: boolean };
  onSelect: () => void;
}) {
  const intent = useHrefPreload(item.disabled ? null : (item.preloadHref ?? null));
  return (
    <button
      type="button"
      role="menuitem"
      aria-checked={item.checked}
      className={`ui-menu-item${item.danger ? ' is-danger' : ''}${item.checked ? ' is-checked' : ''}`}
      disabled={item.disabled}
      title={item.disabled ? item.disabledReason : undefined}
      onPointerEnter={intent.onPointerEnter}
      onPointerLeave={intent.onPointerLeave}
      onPointerDown={intent.onPointerDown}
      onFocus={(event) => {
        if (!autoFocusing.current) intent.onFocus(event);
      }}
      onBlur={intent.onBlur}
      onClick={onSelect}
    >
      {item.swatch ? (
        <span className={`ui-menu-swatch ${MENU_SWATCH_CLASS[item.swatch]}`} aria-hidden="true" />
      ) : item.dot ? (
        <StatusDot tone={item.dot} />
      ) : item.icon ? (
        <Icon name={item.icon} size={14} />
      ) : null}
      <span className="ui-menu-item-label">{item.label}</span>
      {item.meta ? <span className="ui-menu-item-meta">{item.meta}</span> : null}
      {item.checked ? (
        <span className="ui-menu-check" aria-hidden="true">
          <Icon name="check" size={14} />
        </span>
      ) : null}
    </button>
  );
}

export function Menu({ open, anchor, items, onSelect, onClose, align = 'right' }: MenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const autoFocusingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const menu = menuRef.current;
    if (!menu) return;
    const rect = anchor.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const gap = 4;
    const margin = 8;
    let left = align === 'right' ? rect.right - width : rect.left;
    left = Math.min(Math.max(margin, left), window.innerWidth - width - margin);
    let top = rect.bottom + gap;
    if (top + height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - height - gap);
    }
    setPos({ top, left });
    // 滚屏或窗口变化时直接关闭，避免菜单与触发器脱节（ui-spec §4.23）。
    const onViewportChange = (event: Event) => {
      // 菜单自身 max-height 滚动不应关闭菜单；只响应页面/视口滚动。
      if (event.target instanceof Node && menu.contains(event.target)) return;
      onCloseRef.current();
    };
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    autoFocusingRef.current = true;
    menu.querySelector<HTMLButtonElement>('.ui-menu-item:not(:disabled)')?.focus();
    autoFocusingRef.current = false;
    return () => {
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [open, anchor, align]);

  useOverlayLayer(open && Boolean(anchor), () => {
    anchor?.focus();
    onCloseRef.current();
  });

  if (!open || !anchor) return null;

  return createPortal(
    <div
      ref={menuRef}
      className={`ui-menu ui-menu-${align}`}
      role="menu"
      data-ui-menu
      style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
    >
      {items.map((item, index) => (
        <Fragment key={item.id}>
          {item.separatorBefore && index > 0 ? (
            <div className="ui-menu-sep" role="separator" />
          ) : null}
          {item.sectionLabel ? (
            <div className="ui-menu-group-label" role="presentation">
              {item.sectionLabel}
            </div>
          ) : null}
          <MenuItemButton
            item={item}
            autoFocusing={autoFocusingRef}
            onSelect={() => {
              onSelect(item.id);
              onClose();
            }}
          />
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}

export interface MenuButtonProps {
  label: string;
  /** 额外 class（例如移动端隐藏的用户菜单） */
  className?: string;
  items: MenuItem[];
  onSelect: (id: string) => void;
  icon?: IconName;
  iconOnly?: boolean;
  variant?: ButtonVariant;
  size?: ControlSize;
  align?: 'left' | 'right';
  disabled?: boolean;
  disabledReason?: string;
}

/** ⋯ 菜单触发器：点击外部关闭（菜单为 portal，Esc 由 Menu 处理并归还焦点）。 */
export function MenuButton({
  label,
  className,
  items,
  onSelect,
  icon = 'more',
  iconOnly = true,
  variant = 'ghost',
  size = 'sm',
  align = 'right',
  disabled = false,
  disabledReason,
}: MenuButtonProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (wrapRef.current && target && wrapRef.current.contains(target)) return;
      if (target instanceof Element && target.closest('[data-ui-menu]')) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  if (items.length === 0) return null;

  const anchor = open ? (wrapRef.current?.querySelector('button') ?? wrapRef.current) : null;

  return (
    <div className={`ui-menu-anchor${className ? ` ${className}` : ''}`} ref={wrapRef}>
      <Button
        label={label}
        icon={icon}
        iconOnly={iconOnly}
        variant={variant}
        size={size}
        disabled={disabled}
        disabledReason={disabledReason}
        onClick={() => setOpen((prev) => !prev)}
      />
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        align={align}
        onClose={() => setOpen(false)}
        onSelect={(id) => {
          setOpen(false);
          onSelect(id);
        }}
      />
    </div>
  );
}
