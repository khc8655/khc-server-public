import { useEffect, useRef, useState } from 'react';
import { Banner, Button, Card, CodeBlock, InlineError, Row, Stack, type TableEmpty } from '../../ui';
import { ConfirmAction } from '../../patterns';
import { actionMeta, type ActionRef } from '../../registry/actions';
import { zh, fmt } from '../../i18n/zh';
import { formatStamp } from '../../i18n/format';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import type { HostOpsError, HostOpsTaskProgress } from '../../data/hostOps';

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
  title,
  description,
}: {
  error: HostOpsError;
  onRetry?: () => void;
  retryLabel?: string;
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
      {onRetry ? (
        <Button label={retryLabel ?? zh.common.retry} size="sm" onClick={onRetry} />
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
 * 抽屉上下文（Peer 抽屉、Swap 抽屉）用同一份文案渲染成抽屉内确认面板（换内容不换壳）。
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
  return <InlineOpsConfirm {...props} danger={danger} />;
}

function InlineOpsConfirm({ action, title, body, confirmLabel, danger: dangerProp, onCancel, onConfirm }: Omit<OpsConfirmProps, 'inline'>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  const meta = actionMeta(action);
  const danger = dangerProp ?? meta.kind === 'delete';

  useEffect(() => {
    // 确认面板可能出现在长表格下方：挂载时滚到可见处（jsdom 没有 scrollIntoView）。
    ref.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, []);

  return (
    <div ref={ref} role="group" aria-label={title}>
      <Card title={title}>
        <Stack gap={3}>
          {body.split('\n').map((line, index) => (
            <p key={index} className="ui-dialog-text">
              {line}
            </p>
          ))}
          {error ? <InlineError message={error} /> : null}
          <Row gap={2} justify="end">
            <Button label={zh.common.cancel} disabled={pending} onClick={onCancel} />
            <Button
              label={confirmLabel}
              variant={danger ? 'danger' : 'primary'}
              loading={pending}
              disabled={pending}
              onClick={async () => {
                setPending(true);
                setError(null);
                try {
                  await onConfirm();
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setPending(false);
                }
              }}
            />
          </Row>
        </Stack>
      </Card>
    </div>
  );
}
