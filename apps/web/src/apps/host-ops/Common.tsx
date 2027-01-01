import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Banner, Button, Card, CodeBlock, HelpTip, Row, Stack, type TableEmpty } from '../../ui';
import { ConfirmAction, InlineConfirm } from '../../patterns';
import { actionMeta, type ActionRef } from '../../registry/actions';
import { zh, fmt } from '../../i18n/zh';
import { formatStamp } from '../../i18n/format';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import type { HostOpsError, HostOpsTaskProgress } from '../../data/hostOps';

/**
 * 主机运维页把分段装进统一的工作区卡；同一批分段在节点对端抽屉里复用时保持平铺，
 * 默认值 false 就是抽屉场景。
 */
export const OpsFrameContext = createContext(false);

/** 分段容器：卡片头（标题或内联文本 Tab + 本段操作）+ 贴边表体。 */
export function OpsPanel({
  title,
  lead,
  actions,
  children,
}: {
  title: string;
  /** 替换标题的内联文本 Tab */
  lead?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const framed = useContext(OpsFrameContext);
  if (!framed) {
    return (
      <Stack gap={3}>
        {lead || actions ? (
          <Row justify="between" align="center" gap={2} wrap>
            {lead ?? <span />}
            {actions ? (
              <Row gap={2} wrap align="center">
                {actions}
              </Row>
            ) : null}
          </Row>
        ) : null}
        {children}
      </Stack>
    );
  }
  return (
    <section className="ui-card ui-ops-panel">
      <header className="ui-ops-panel-h">
        {lead ?? <h2 className="ui-ops-panel-title">{title}</h2>}
        {actions ? <div className="ui-ops-panel-actions">{actions}</div> : null}
      </header>
      <div className="ui-ops-panel-b">{children}</div>
    </section>
  );
}

/** 工作区卡内的小节；抽屉里就是一张普通卡片。 */
export function OpsSection({
  title,
  help,
  action,
  children,
}: {
  title: string;
  help?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const framed = useContext(OpsFrameContext);
  if (!framed) {
    return (
      <Card title={title} help={help} action={action}>
        <Stack gap={3}>{children}</Stack>
      </Card>
    );
  }
  return (
    <section className="ui-ops-section">
      <header className="ui-ops-section-h">
        <span className="ui-ops-section-title">
          {title}
          {help ? <HelpTip content={help} label={`${title}${zh.common.help}`} /> : null}
        </span>
        {action ? <div className="ui-ops-panel-actions">{action}</div> : null}
      </header>
      <div className="ui-ops-panel-b">{children}</div>
    </section>
  );
}

/** 内联文本 Tab：激活态底部 2px 线，代替第二排灰底分段控件。 */
export function OpsTabs({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  return (
    <div className="ui-ops-tabs" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`ui-ops-tab${option.value === value ? ' is-active' : ''}`}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function hostOpsErrorTitle(error: HostOpsError | null): string {
  if (!error) return zh.hostOps.errors.E_UNKNOWN;
  const dictionary = zh.hostOps.errors as Record<string, string>;
  return dictionary[error.code] ?? zh.hostOps.errors.E_UNKNOWN;
}

/** 长任务错误的 details 里带 `taskId: xxx`（data/hostOps.ts 的 taskErrorResult）；取出来给用户核对。 */
export function hostOpsErrorTaskId(error: HostOpsError | null): string | null {
  const match = /taskId:\s*(\S+)/.exec(error?.details ?? '');
  return match?.[1] ?? null;
}

/** 任务结果未知（超时 / 轮询失败 / 没拿到编号）：重试会重复提交写操作，界面只能引导「刷新查看」。 */
export function isHostOpsTaskUnknown(error: HostOpsError | null): boolean {
  return (
    error?.code === 'E_TASK_TIMEOUT' || error?.code === 'E_TASK_POLL' || error?.code === 'E_TASK_NO_ID'
  );
}

/**
 * 错误提示：主文案只显示中文映射；原始错误码 / 适配器原文放在可展开详情里。
 * 长任务错误额外显示任务 ID，便于核对是否仍在主机上执行。
 */
export function HostOpsErrorBanner({
  error,
  onRetry,
  retryLabel,
  extraAction,
  title,
  description,
}: {
  error: HostOpsError;
  onRetry?: () => void;
  retryLabel?: string;
  extraAction?: ReactNode;
  /** 场景化标题（例如 fw.confirm 的 E_CONFLICT = 确认已超时）；不传则按错误码映射。 */
  title?: string;
  description?: string;
}) {
  const [open, setOpen] = useState(false);
  const details = [
    `code: ${error.code}`,
    error.message ? `message: ${error.message}` : '',
    error.details ? error.details : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const taskId = hostOpsErrorTaskId(error);
  const taskLine = taskId ? fmt(zh.hostOps.taskIdLabel, { taskId }) : '';
  const desc = [description, taskLine].filter(Boolean).join(' · ') || undefined;
  return (
    <Stack gap={2}>
      <Banner
        tone="danger"
        title={title ?? hostOpsErrorTitle(error)}
        description={desc}
        action={
          <Button
            label={open ? zh.hostOps.detailsHide : zh.hostOps.detailsShow}
            size="sm"
            onClick={() => setOpen((value) => !value)}
          />
        }
      />
      {open ? <CodeBlock code={details} label={zh.hostOps.detailsShow} /> : null}
      {onRetry || extraAction ? (
        <Row gap={2} wrap>
          {onRetry ? (
            <Button label={retryLabel ?? zh.common.retry} size="sm" onClick={onRetry} />
          ) : null}
          {extraAction}
        </Row>
      ) : null}
    </Stack>
  );
}

/* --------------------------------------------------------- 离线四态（#08） */

/** 离线时「重试连接」：走工作区统一的 refreshRuntime（与壳层离线 Banner 同一入口）。 */
function OfflineRetryButton() {
  const { refreshRuntime, overviewQuery } = useHubChannelsContext();
  return (
    <Button
      label={zh.hostOps.offlineRetry}
      size="sm"
      loading={overviewQuery.isFetching}
      onClick={() => void refreshRuntime()}
    />
  );
}

/** 离线且本次会话没有缓存：表体显示中性空态（不显示无限骨架）。 */
export function hostOpsOfflineEmpty(objectLabel: string): TableEmpty {
  return {
    icon: 'server',
    title: fmt(zh.hostOps.offlineEmptyTitle, { object: objectLabel }),
    description: zh.hostOps.offlineEmptyDesc,
    action: <OfflineRetryButton />,
  };
}

/** 离线且有缓存：标注「数据截至 HH:mm」。updatedAt 为 0 表示没有缓存。 */
export function OfflineCacheNote({ disabled, updatedAt }: { disabled: boolean; updatedAt: number }) {
  if (!disabled || !updatedAt) return null;
  return (
    <p className="ui-field-help">
      {fmt(zh.hostOps.offlineCachedAt, { time: formatStamp(updatedAt) })}
    </p>
  );
}

/**
 * 离线行数据：有缓存照常展示；没有缓存给空数组（配合 hostOpsOfflineEmpty），
 * 不让 Table 因 rows === undefined 停在骨架上。
 */
export function offlineRows<T>(disabled: boolean, rows: T[] | undefined): T[] | undefined {
  if (disabled && rows === undefined) return [];
  return rows;
}

/* ------------------------------------------------------ 长任务进度（#07） */

/** 任务执行中的秒表：running 为真时每秒 +1，结束归零。 */
export function useTaskElapsed(running: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) {
      setSeconds(0);
      return;
    }
    const started = Date.now();
    setSeconds(0);
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return seconds;
}

/** 「执行中 · 已 N 秒 · 任务 xxx」：长任务期间替代单纯的按钮 loading。 */
export function TaskRunningNote({
  running,
  progress,
}: {
  running: boolean;
  progress?: HostOpsTaskProgress | null;
}) {
  const seconds = useTaskElapsed(running);
  if (!running) return null;
  return (
    <p className="ui-field-help" role="status">
      {progress?.taskId
        ? fmt(zh.hostOps.taskRunningWithId, { seconds: String(seconds), taskId: progress.taskId })
        : fmt(zh.hostOps.taskRunning, { seconds: String(seconds) })}
    </p>
  );
}

export interface OpsConfirmProps {
  action: ActionRef;
  title: string;
  body: string;
  confirmLabel: string;
  targetName?: string;
  /** 确认按钮是否用危险色；默认按注册表 kind（delete 才危险色），与 ConfirmAction 一致。 */
  danger?: boolean;
  /** 为真时渲染为抽屉内面板（ui-guidelines §8.3：抽屉内不再叠 Dialog），否则用页面级 ConfirmAction。 */
  inline?: boolean;
  onCancel: () => void;
  /** 失败时抛错：错误留在确认面板内，便于原地重试。 */
  onConfirm: () => Promise<void>;
}

/**
 * 运维写操作的 L2 确认：页面上下文用 ConfirmAction 对话框；
 * 抽屉上下文（Peer 抽屉、Swap 抽屉）用同一份文案渲染成抽屉内 InlineConfirm（换内容不换壳）。
 */
export function OpsConfirm({ inline = false, danger, ...props }: OpsConfirmProps) {
  if (!inline) {
    return (
      <ConfirmAction
        open
        action={props.action}
        title={props.title}
        body={props.body}
        confirmLabel={props.confirmLabel}
        targetName={props.targetName}
        onCancel={props.onCancel}
        onConfirm={props.onConfirm}
      />
    );
  }
  const meta = actionMeta(props.action);
  return (
    <InlineConfirm
      title={props.title}
      body={props.body.split('\n')}
      confirmLabel={props.confirmLabel}
      tone={(danger ?? meta.kind === 'delete') ? 'danger' : 'warn'}
      onCancel={props.onCancel}
      onConfirm={props.onConfirm}
    />
  );
}
