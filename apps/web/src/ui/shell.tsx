import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Icon, Link, ScopeChip, StatusDot, SyncStatus, Truncate, type SyncStatusProps, type Tone } from './primitives';
import { statusTone } from '../registry/statusTone';
import { Menu, MenuButton, type MenuItem } from './overlays';
import { useOverlayLayer } from './overlayStack';
import type { ActionRef } from '../registry/actions';
import { actionLabel, actionMeta } from '../registry/actions';
import { fmt, zh } from '../i18n/zh';

export type ThemeMode = 'light' | 'dark' | 'system';
export type AccentPreset = 'blue' | 'zinc' | 'teal' | 'indigo';

/* ----------------------------------------------------------------- 单顶栏 */

export interface NavItem {
  key: string;
  label: string;
  href: string;
  active: boolean;
}

export interface NavHub {
  id: string;
  name: string;
  status: 'online' | 'offline' | 'unknown';
  meta?: string;
}

/** 品牌标记：图标 + 名称（顶栏只放图标，登录页带名称）。 */
export function BrandMark({ label }: { label?: string }) {
  return (
    <span className="ui-brand-mark">
      <span className="ui-brand-logo" aria-hidden="true">
        <Icon name="brand" size={14} />
      </span>
      {label ? <span className="ui-brand-name">{label}</span> : null}
    </span>
  );
}

/** 节点状态点：走统一映射，离线与表格、Badge 一样是 danger。 */
function hubStatusTone(status: NavHub['status']): Tone {
  return statusTone(status);
}

const BACK_TO_OVERVIEW_ID = 'nav:overview';

/** 上下文节点切换下拉：全局页显示「全部节点」，节点页显示当前节点。 */
export function NodeSwitcher({
  hubs,
  activeHub,
  onSelectHub,
  onBackToOverview,
  hubHref,
}: {
  hubs: NavHub[];
  activeHub: NavHub | null;
  onSelectHub: (hubId: string) => void;
  /** 切到某节点后落在哪个地址（预热用，与 onSelectHub 同口径）。 */
  hubHref: (hubId: string) => string;
  onBackToOverview: () => void;
}) {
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

  const items: MenuItem[] = [
    ...(activeHub
      ? [{ id: BACK_TO_OVERVIEW_ID, label: zh.nav.backToOverview, preloadHref: '/' }]
      : []),
    ...hubs.map((hub, index) => ({
      id: hub.id,
      label: hub.name,
      dot: hubStatusTone(hub.status),
      meta: hub.meta,
      checked: activeHub?.id === hub.id,
      preloadHref: activeHub?.id === hub.id ? undefined : hubHref(hub.id),
      separatorBefore: index === 0 && Boolean(activeHub),
    })),
  ];
  const name = activeHub?.name ?? zh.nav.allNodes;
  const anchor = open ? (wrapRef.current?.querySelector('button') ?? null) : null;

  return (
    <div className="ui-switcher-wrap" ref={wrapRef}>
      <button
        type="button"
        className="ui-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${zh.nav.switchHub}：${name}`}
        title={name}
        onClick={() => setOpen((prev) => !prev)}
      >
        {activeHub ? <StatusDot tone={hubStatusTone(activeHub.status)} /> : null}
        <span className="ui-switcher-name">{name}</span>
        <span className="ui-switcher-caret" aria-hidden="true" />
      </button>
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        align="left"
        onClose={() => setOpen(false)}
        onSelect={(id) => {
          setOpen(false);
          if (id === BACK_TO_OVERVIEW_ID) onBackToOverview();
          else onSelectHub(id);
        }}
      />
    </div>
  );
}

export interface TopNavProps {
  brand: string;
  /** 当前上下文的单排导航：全局页 3 项，节点页 4～5 项。 */
  tabs: NavItem[];
  tabsLabel: string;
  hubs: NavHub[];
  activeHub: NavHub | null;
  onSelectHub: (hubId: string) => void;
  hubHref: (hubId: string) => string;
  onBackToOverview: () => void;
  onOpenMenu: () => void;
  onOpenPalette: () => void;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  accent?: AccentPreset;
  onAccentChange?: (accent: AccentPreset) => void;
  userName?: string;
  onLogout: () => void;
  onLogoutAll?: () => void;
  onOpenTotp?: () => void;
  /** 任务入口（仅节点上下文传入；全局页不渲染）。 */
  /** 节点页的连接指示与整页刷新；全局页为空。 */
  status?: ReactNode;
  taskEntry?: ReactNode;
}

export function TopNav({
  brand,
  tabs,
  tabsLabel,
  hubs,
  activeHub,
  onSelectHub,
  hubHref,
  onBackToOverview,
  onOpenMenu,
  onOpenPalette,
  theme,
  onThemeChange,
  accent = 'zinc',
  onAccentChange,
  userName,
  onLogout,
  onLogoutAll,
  onOpenTotp,
  status,
  taskEntry,
}: TopNavProps) {
  const accentOptions: ReadonlyArray<{ id: AccentPreset; label: string }> = [
    { id: 'zinc', label: zh.common.accentZinc },
    { id: 'blue', label: zh.common.accentBlue },
    { id: 'teal', label: zh.common.accentTeal },
    { id: 'indigo', label: zh.common.accentIndigo },
  ];
  const themeMenuItems: MenuItem[] = [
    { id: 'light', label: zh.common.themeLight, icon: 'sun', checked: theme === 'light' },
    { id: 'dark', label: zh.common.themeDark, icon: 'moon', checked: theme === 'dark' },
    { id: 'system', label: zh.common.themeSystem, icon: 'settings', checked: theme === 'system' },
    ...(onAccentChange
      ? accentOptions.map((option, index) => ({
          id: `accent:${option.id}`,
          label: option.label,
          swatch: option.id,
          checked: accent === option.id,
          separatorBefore: index === 0,
          sectionLabel: index === 0 ? zh.common.themeAccentGroup : undefined,
        }))
      : []),
  ];

  return (
    <header className="ui-topnav">
      <div className="ui-topnav-inner">
        <button type="button" className="ui-topnav-menu" aria-label={zh.app.menu} onClick={onOpenMenu}>
          <Icon name="menu" size={16} />
        </button>
        <Link to="/" label={brand} className="ui-brand-home">
          <BrandMark />
        </Link>
        <span className="ui-topnav-slash" aria-hidden="true">
          /
        </span>
        <NodeSwitcher
          hubs={hubs}
          activeHub={activeHub}
          onSelectHub={onSelectHub}
          hubHref={hubHref}
          onBackToOverview={onBackToOverview}
        />
        <nav className="ui-topnav-tabs" aria-label={tabsLabel}>
          {tabs.map((item) => (
            <Link
              key={item.key}
              to={item.href}
              className={`ui-topnav-tab${item.active ? ' is-active' : ''}`}
              aria-current={item.active ? 'page' : undefined}
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="ui-topnav-right">
          {status ? <div className="ui-topnav-status">{status}</div> : null}
          <button
            type="button"
            className="ui-topnav-search-btn"
            aria-label={zh.common.search}
            onClick={onOpenPalette}
          >
            <Icon name="search" size={16} />
          </button>
          <button
            type="button"
            className="ui-topnav-search"
            aria-label={zh.common.searchPalette}
            onClick={onOpenPalette}
          >
            <span>{zh.common.search}</span>
            <span className="ui-kbd">⌘K</span>
          </button>
          {taskEntry ?? null}
          <MenuButton
            label={zh.common.theme}
            icon={theme === 'dark' ? 'moon' : 'sun'}
            iconOnly
            variant="ghost"
            items={themeMenuItems}
            onSelect={(id) => {
              if (id.startsWith('accent:')) {
                onAccentChange?.(id.slice(7) as AccentPreset);
                return;
              }
              onThemeChange(id as ThemeMode);
            }}
          />
          {userName ? (
            <MenuButton
              className="ui-topnav-user"
              label={userName}
              icon="users"
              iconOnly={false}
              variant="ghost"
              size="sm"
              items={[
                ...(onOpenTotp ? [{ id: 'totp', label: '两步验证（TOTP）', icon: 'shield' as const }] : []),
                ...(onLogoutAll ? [{ id: 'logoutAll', label: '退出全部设备', icon: 'key' as const }] : []),
                { id: 'logout', label: zh.common.logout, icon: 'lock' as const },
              ]}
              onSelect={(id) => {
                if (id === 'totp') onOpenTotp?.();
                else if (id === 'logoutAll') onLogoutAll?.();
                else if (id === 'logout') onLogout();
              }}
            />
          ) : (
            <Button label={zh.common.logout} variant="ghost" size="sm" onClick={onLogout} />
          )}
        </div>
        <span className="ui-topnav-theme" aria-live="polite">
          {theme === 'system' ? zh.common.themeSystem : theme === 'dark' ? zh.common.themeDark : zh.common.themeLight}
        </span>
      </div>
    </header>
  );
}

export interface NavDrawerProps {
  open: boolean;
  onClose: () => void;
  brand: string;
  globalItems: NavItem[];
  /** 节点页导航；全局页为空。 */
  hubItems: NavItem[];
  hubs: NavHub[];
  activeHub: NavHub | null;
  onCreateHub: () => void;
}

/** 手机（≤639px）导航抽屉：顶栏放不下的 Tab 与节点直达列表都在这里。 */
export function NavDrawer({
  open,
  onClose,
  brand,
  globalItems,
  hubItems,
  hubs,
  activeHub,
  onCreateHub,
}: NavDrawerProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  useOverlayLayer(open, onClose);
  useEffect(() => {
    if (open) panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [open]);

  if (!open) return null;

  const navList = (items: NavItem[], label: string) => (
    <nav className="ui-navdrawer-list" aria-label={label}>
      {items.map((item) => (
        <Link
          key={item.key}
          to={item.href}
          className={`ui-navdrawer-item${item.active ? ' is-active' : ''}`}
          aria-current={item.active ? 'page' : undefined}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );

  return (
    <>
      <div className="ui-scrim ui-navdrawer-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="ui-navdrawer" ref={panelRef} aria-label={zh.app.menu}>
        <div className="ui-navdrawer-head">
          <BrandMark label={brand} />
          <Button label={zh.common.close} icon="x" iconOnly variant="ghost" size="sm" onClick={onClose} />
        </div>
        {navList(globalItems, brand)}
        {hubItems.length > 0 ? (
          <>
            <p className="ui-navdrawer-group">{activeHub?.name ?? zh.nav.currentHub}</p>
            {navList(hubItems, zh.nav.currentHub)}
          </>
        ) : null}
        <div className="ui-navdrawer-group-row">
          <p className="ui-navdrawer-group">{zh.nav.hubs}</p>
          <Button label={zh.actions['hub.create']} icon="plus" iconOnly variant="ghost" size="sm" onClick={onCreateHub} />
        </div>
        <nav className="ui-navdrawer-list" aria-label={zh.nav.hubs}>
          {hubs.map((hub) => (
            <Link
              key={hub.id}
              to={`/hubs/${encodeURIComponent(hub.id)}`}
              className={`ui-navdrawer-item${activeHub?.id === hub.id ? ' is-active' : ''}`}
              aria-current={activeHub?.id === hub.id ? 'page' : undefined}
            >
              <StatusDot tone={hubStatusTone(hub.status)} />
              <span className="ui-navdrawer-name">
                <Truncate text={hub.name} />
              </span>
            </Link>
          ))}
        </nav>
      </aside>
    </>
  );
}

/** 节点工作区页头右侧的公共附属内容（连接指示 + 整页刷新），由外壳注入。 */
export interface ConnectionIndicatorData {
  state: { label: string; tone: Tone };
  rows: ReadonlyArray<{ name: string; channel: string }>;
  /** 数据时间等补充说明：顶栏放不下时只在弹层里看得到。 */
  note?: string;
}

/** 统一连接指示：三态 + 点开看每类数据走哪条通道。 */
export function ConnectionPill({ connection }: { connection: ConnectionIndicatorData }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ui-conn">
      <button
        type="button"
        className={`ui-conn-pill is-${connection.state.tone}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <StatusDot tone={connection.state.tone} />
        <span className="ui-conn-label">{connection.state.label}</span>
      </button>
      {open ? (
        <div className="ui-conn-panel" role="dialog" aria-label={zh.nav.connectionChannels}>
          <div className="ui-conn-panel-title">{zh.nav.connectionChannels}</div>
          {connection.rows.map((row) => (
            <div className="ui-conn-row" key={row.name}>
              <span className="ui-conn-row-name">{row.name}</span>
              <span className="ui-muted">{row.channel}</span>
            </div>
          ))}
          {connection.note ? <div className="ui-conn-note">{connection.note}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------- PageHeader */

export interface PageHeaderProps {
  title: string;
  scope?: string;
  summary?: string;
  meta?: ReactNode;
  sync?: SyncStatusProps;
  primaryAction?: ActionRef;
  secondaryActions?: ActionRef[];
  moreActions?: ActionRef[];
  pendingAction?: ActionRef['id'];
  /** 自定义右侧操作区（生命周期重构后的页面使用） */
  actions?: ReactNode;
  actionsDisabled?: boolean;
  actionsDisabledReason?: string;
  actionDisabled?: (action: ActionRef) => string | null | undefined;
  onAction?: (action: ActionRef) => void;
  children?: ReactNode;
  /** 标题前的小图形（节点身份头的状态点）。 */
  leading?: ReactNode;
  /** 节点工作区里顶栏已显示节点名与当前 Tab：标题只留给读屏，不再放节点标签。 */
  titleInNav?: boolean;
}

export function PageHeader({
  title,
  scope,
  summary,
  meta,
  sync,
  primaryAction,
  secondaryActions,
  moreActions,
  pendingAction,
  actions,
  actionsDisabled = false,
  actionsDisabledReason,
  actionDisabled,
  onAction,
  children,
  titleInNav = false,
  leading,
}: PageHeaderProps) {
  const dispatch = (action: ActionRef) => onAction?.(action);
  const resolvedDisabled = (action: ActionRef): { disabled: boolean; reason?: string } => {
    if (actionsDisabled && action.id !== 'app.history') {
      return { disabled: true, reason: actionsDisabledReason };
    }
    const reason = actionDisabled?.(action);
    return { disabled: Boolean(reason), reason: reason ?? actionsDisabledReason };
  };

  const chip = titleInNav ? undefined : scope;
  const hasSub = Boolean(chip || summary || meta || sync);
  const hasActions = Boolean(
    actions || primaryAction || secondaryActions?.length || moreActions?.length,
  );
  // 只剩读屏标题时整块移出布局，不留空行。
  const titleOnly = titleInNav && !hasSub && !hasActions && !children;

  return (
    <div
      className={`ui-page-head${titleInNav ? ' is-title-in-nav' : ''}${titleOnly ? ' sr-only' : ''}`}
    >
      <div className="ui-page-head-main">
        <h1 className={titleInNav ? 'sr-only' : 'ui-page-title'}>
          {leading}
          <Truncate text={title} as="div" />
        </h1>
        {hasSub ? (
          <div className="ui-page-sub">
            {chip ? <ScopeChip name={chip} /> : null}
            {summary ? (
              <span className="ui-page-summary">
                <Truncate text={summary} />
              </span>
            ) : null}
            {meta ? <span className="ui-page-meta">{meta}</span> : null}
            {sync ? <SyncStatus {...sync} /> : null}
          </div>
        ) : null}
        {children}
      </div>
      {hasActions ? (
        <div className="ui-page-actions">
          {actions}
          {secondaryActions?.map((action) => {
            const state = resolvedDisabled(action);
            return (
              <Button
                key={action.id}
                label={actionLabel(action)}
                icon={actionMeta(action).icon}
                variant="default"
                size="md"
                loading={pendingAction === action.id}
                disabled={state.disabled}
                disabledReason={state.reason}
                onClick={() => dispatch(action)}
              />
            );
          })}
          {moreActions && moreActions.length > 0 ? (
            <MenuButton
              label={zh.common.more}
              variant="default"
              size="md"
              items={moreActions.map((action) => ({
                id: action.id,
                label: actionLabel(action),
                icon: actionMeta(action).icon,
                danger: actionMeta(action).kind === 'delete',
              }))}
              disabled={actionsDisabled}
              disabledReason={actionsDisabledReason}
              onSelect={(id) => {
                const action = moreActions.find((item) => item.id === id);
                if (action) dispatch(action);
              }}
            />
          ) : null}
          {primaryAction ? (() => {
            const state = resolvedDisabled(primaryAction);
            return (
              <Button
                label={actionLabel(primaryAction)}
                icon={actionMeta(primaryAction).icon}
                variant="primary"
                loading={pendingAction === primaryAction.id}
                disabled={state.disabled}
                disabledReason={state.reason}
                onClick={() => dispatch(primaryAction)}
              />
            );
          })() : null}
        </div>
      ) : null}
    </div>
  );
}


/* ------------------------------------------------------------- LoginShell */

export function LoginShell({
  brand,
  title,
  subtitle,
  children,
}: {
  brand: string;
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <main className="ui-login">
      <div className="ui-login-card">
        <div className="ui-login-brand">
          <BrandMark label={brand} />
        </div>
        <p className="ui-login-status">
          <StatusDot tone="neutral" />
          <span>
            {zh.app.controlPlane} · {zh.app.subtitle}
          </span>
        </p>
        <h1 className="ui-login-title">{title}</h1>
        <p className="ui-login-subtitle">{subtitle}</p>
        {children}
      </div>
    </main>
  );
}
