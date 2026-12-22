import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { IconName } from './icons';
import { Button, Icon, type ErrorNotice, type Tone } from './primitives';
import { zh } from '../i18n/zh';

/* ------------------------------------------------------------------ Toast */

export function Toast({
  message,
  actionLabel,
  onAction,
  onDismiss,
}: {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div className="ui-toast" role="status" aria-live="polite">
      <span className="ui-toast-text">{message}</span>
      {actionLabel ? (
        <button type="button" className="ui-toast-act" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
      {onDismiss ? (
        <button
          type="button"
          className="ui-toast-close"
          aria-label={zh.common.close}
          onClick={onDismiss}
        >
          <Icon name="x" size={14} />
        </button>
      ) : null}
    </div>
  );
}

/** 底部居中 Toast 宿主：4 秒消失、悬停暂停、新的替换旧的（ui-spec §4.24）。 */
export function ToastHost({
  toast,
  onDismiss,
}: {
  toast: { message: string; actionLabel?: string; onAction?: () => void } | null;
  onDismiss: () => void;
}) {
  const timer = useRef<number | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!toast || paused) return;
    timer.current = window.setTimeout(onDismiss, 4000);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [toast, paused, onDismiss]);

  if (!toast) return null;
  return (
    <div
      className="ui-toast-host"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <Toast message={toast.message} actionLabel={toast.actionLabel} onAction={toast.onAction} onDismiss={onDismiss} />
    </div>
  );
}

/* ------------------------------------------------------------ ErrorNotice */

export interface ErrorNoticeItem extends ErrorNotice {
  id: number;
}

/**
 * 全局错误提示宿主（S-04）：红色、持久、可关闭，不自动消失；最多同时 3 条，新的在下。
 * 原始错误折叠进「详情」。成功反馈仍走 ToastHost。
 */
export function ErrorNoticeHost({
  notices,
  onDismiss,
}: {
  notices: ErrorNoticeItem[];
  onDismiss: (id: number) => void;
}) {
  if (notices.length === 0) return null;
  return (
    <div className="ui-notice-host" aria-label={zh.feedback.errorRegion}>
      {notices.map((notice) => (
        <div key={notice.id} className="ui-notice" role="alert">
          <span className="ui-notice-icon">
            <Icon name="alert" size={16} />
          </span>
          <div className="ui-notice-text">
            <span className="ui-notice-title">{notice.title}</span>
            {notice.detail ? (
              <details className="ui-notice-detail">
                <summary>{zh.feedback.details}</summary>
                <pre>{notice.detail}</pre>
              </details>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-notice-close"
            aria-label={zh.common.close}
            onClick={() => onDismiss(notice.id)}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** 纯函数：追加一条错误提示（同 title+detail 去重，超出上限丢最旧的）。 */
export function pushErrorNotice(
  list: ErrorNoticeItem[],
  notice: ErrorNotice,
  id: number,
  max = 3,
): ErrorNoticeItem[] {
  const rest = list.filter((item) => !(item.title === notice.title && item.detail === notice.detail));
  return [...rest, { ...notice, id }].slice(-max);
}

/* ----------------------------------------------------------------- Banner */

export interface BannerProps {
  tone: Tone;
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: IconName;
  /** 原始错误等技术细节：折叠在「详情」里，不直接摊在标题上（S-05）。 */
  detail?: string;
}

/**
 * tone → 图标映射（ui-spec §3.4 封闭图标集内选型）：
 * ok/warn/danger 用对勾与警示三角；info/neutral 都是「说明」语义，统一用圆圈 i，
 * 靠色调（蓝/灰）区分强调级别。warn 与 danger 共用三角属既定取舍（色弱区分见走查 P2-8）。
 */
export const bannerIcon: Record<Tone, IconName> = {
  ok: 'check',
  warn: 'alert',
  danger: 'alert',
  info: 'info',
  neutral: 'info',
};

export function Banner({ tone, title, description, action, icon, detail }: BannerProps) {
  return (
    <div className={`ui-banner ui-banner-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <span className="ui-banner-icon">
        <Icon name={icon ?? bannerIcon[tone]} size={16} />
      </span>
      <div className="ui-banner-text">
        <span className="ui-banner-title">{title}</span>
        {description ? <span className="ui-banner-desc">{description}</span> : null}
        {detail ? (
          <details className="ui-banner-detail">
            <summary>{zh.feedback.details}</summary>
            <pre>{detail}</pre>
          </details>
        ) : null}
      </div>
      {action ? <div className="ui-banner-action">{action}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------- InlineError */

export interface InlineErrorProps {
  message: string;
  /** 给了就在原因旁放「重试」按钮（§8.5 / §8.11：InlineError = 原因 + [重试]） */
  onRetry?: () => void | Promise<void>;
  retryLabel?: string;
  /** 机器可读的错误码，弱化显示在原因后，便于排查 */
  code?: string;
  /** 给了就显示关闭按钮：动作失败的错误不自动消失，由用户关掉或下次操作时清除 */
  onDismiss?: () => void;
}

/**
 * 就地错误（DS-06）：失败信息留在出错的上下文里，不自动消失。
 * Banner(danger) 只留给页面级持续状态（离线、未生效）。
 */
export function InlineError({ message, onRetry, retryLabel, code, onDismiss }: InlineErrorProps) {
  if (!onRetry && !code && !onDismiss) {
    return (
      <p className="ui-inline-error" role="alert">
        {message}
      </p>
    );
  }
  return (
    <div className="ui-inline-error ui-inline-error-row" role="alert">
      <span className="ui-inline-error-text">
        {message}
        {code ? <span className="ui-inline-error-code mono">{code}</span> : null}
      </span>
      {onRetry ? (
        <Button label={retryLabel ?? zh.common.retry} size="sm" onClick={onRetry} />
      ) : null}
      {onDismiss ? (
        <Button label={zh.common.close} icon="x" iconOnly variant="ghost" size="sm" onClick={onDismiss} />
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------- EmptyState */

export interface EmptyStateProps {
  icon: IconName;
  title: string;
  description?: string;
  action?: ReactNode;
}

export function EmptyState({ icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="ui-empty">
      <span className="ui-empty-icon">
        <Icon name={icon} size={20} />
      </span>
      <h4 className="ui-empty-title">{title}</h4>
      {description ? <p className="ui-empty-desc">{description}</p> : null}
      {action ? <div className="ui-empty-action">{action}</div> : null}
    </div>
  );
}

/* ---------------------------------------------------------------- Skeleton */

export function Skeleton({
  width = '100%',
  height = 10,
}: {
  width?: number | string;
  height?: number;
}) {
  return <span className="ui-skeleton" style={{ width, height }} aria-hidden="true" />;
}

/* ------------------------------------------------------------- ProgressBar */

export function ProgressBar({
  value,
  tone = 'accent',
  label,
}: {
  value: number;
  tone?: 'accent' | 'ok' | 'danger' | 'warn';
  label?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="ui-progress-wrap">
      {label ? (
        <div className="ui-progress-meta">
          <span>{label}</span>
          <span className="num">{clamped}%</span>
        </div>
      ) : null}
      <div
        className="ui-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        aria-label={label}
      >
        <div className={`ui-progress-fill ${tone}`} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
}
