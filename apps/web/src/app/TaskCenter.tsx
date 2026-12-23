import { useEffect, useState } from 'react';
import { useRouterState } from '@tanstack/react-router';
import type { AgentTaskSummary, TaskState } from '@khc/contracts';
import { useOptionalHubChannelsContext } from './HubChannelsProvider';
import { useOptionalBatchAgentUpgrade } from './BatchAgentUpgradeProvider';
import type { BatchUpgradePhase, BatchUpgradeProgress } from '../data/batchAgentUpgrade';
import { deriveTaskCenter, taskActionTitle, taskStateLabel } from '../data/tasks';
import {
  Badge,
  Button,
  Card,
  Drawer,
  EmptyState,
  ProgressBar,
  Row,
  Stack,
  StatusDot,
  type Tone,
} from '../ui';
import { fmt, zh } from '../i18n/zh';
import { formatAbsoluteTime } from '../i18n/format';

function badgeFor(state: TaskState): { tone: Tone; label: string } {
  const label = taskStateLabel(state);
  if (state === 'done') return { tone: 'ok', label };
  if (state === 'error') return { tone: 'danger', label };
  if (state === 'canceled') return { tone: 'neutral', label };
  if (state === 'running') return { tone: 'info', label };
  return { tone: 'neutral', label };
}

function phaseLabel(phase: BatchUpgradePhase): string {
  if (phase === 'dispatching') return zh.overview.batchUpgradePhaseDispatching;
  if (phase === 'verifying') return zh.overview.batchUpgradePhaseVerifying;
  return zh.overview.batchUpgradePhaseCooldown;
}

function BatchUpgradeTaskCard({
  progress,
  stopRequested,
  onStop,
  onClear,
}: {
  progress: BatchUpgradeProgress;
  stopRequested: boolean;
  onStop: () => void;
  onClear: () => void;
}) {
  const isRunning = progress.state === 'running';
  const badge: { tone: Tone; label: string } =
    progress.state === 'done'
      ? { tone: 'ok', label: '已完成' }
      : progress.state === 'failed'
        ? { tone: 'danger', label: '已中止' }
        : progress.state === 'stopped'
          ? { tone: 'warn', label: '已停止' }
          : { tone: 'info', label: phaseLabel(progress.phase) };

  const currentIdx = Math.min(progress.total, progress.done + (isRunning && progress.phase !== 'cooldown' ? 1 : 0));
  const percent = Math.round((progress.done / Math.max(1, progress.total)) * 100);

  return (
    <Card
      title={`${zh.overview.batchUpgradeAction} · v${progress.targetVersion}`}
      action={<Badge tone={badge.tone} label={badge.label} />}
    >
      <Stack gap={3}>
        <ProgressBar
          value={progress.state === 'done' ? 100 : percent}
          tone={
            progress.state === 'failed'
              ? 'danger'
              : progress.state === 'done'
                ? 'ok'
                : progress.state === 'stopped'
                  ? 'warn'
                  : 'accent'
          }
        />
        <Row justify="between" gap={2}>
          <span className="ui-muted">
            {progress.state === 'running'
              ? fmt(zh.overview.batchUpgradeRunning, {
                  current: progress.currentName,
                  done: Math.max(1, currentIdx),
                  total: progress.total,
                  phase: phaseLabel(progress.phase),
                })
              : progress.state === 'done'
                ? fmt(zh.overview.batchUpgradeDone, { total: progress.total })
                : progress.state === 'stopped'
                  ? fmt(zh.overview.batchUpgradeStoppedTitle, {
                      done: progress.done,
                      total: progress.total,
                    })
                  : fmt(zh.overview.batchUpgradeFailedTitle, {
                      name: progress.failedName,
                      done: progress.done,
                      total: progress.total,
                    })}
          </span>
          <span className="ui-muted num">
            {progress.done}/{progress.total}
          </span>
        </Row>
        {progress.state === 'failed' ? (
          <p className="ui-inline-error">{progress.reason}</p>
        ) : null}
        {progress.state === 'stopped' && progress.stoppedBeforeName ? (
          <p className="ui-muted">
            {fmt(zh.overview.batchUpgradeStoppedDesc, { next: progress.stoppedBeforeName })}
          </p>
        ) : null}
        <Row gap={2}>
          {isRunning ? (
            <Button
              size="sm"
              label={stopRequested ? zh.overview.batchUpgradeStoppingHint : zh.overview.batchUpgradeStopBtn}
              disabled={stopRequested}
              onClick={onStop}
            />
          ) : (
            <Button size="sm" label={zh.common.close} onClick={onClear} />
          )}
        </Row>
      </Stack>
    </Card>
  );
}

function TaskCard({ task }: { task: AgentTaskSummary }) {
  const badge = badgeFor(task.state);
  return (
    <Card title={taskActionTitle(task.app, task.action)} action={<Badge tone={badge.tone} label={badge.label} />}>
      <Stack gap={3}>
        <ProgressBar
          value={task.progress}
          tone={task.state === 'error' ? 'danger' : task.state === 'done' ? 'ok' : 'accent'}
        />
        <Row justify="between" gap={2}>
          <span className="ui-muted">{fmt(zh.tasks.updatedAt, { time: formatAbsoluteTime(task.updatedAt) })}</span>
          <span className="ui-muted">{fmt(zh.tasks.progress, { progress: task.progress })}</span>
        </Row>
        {task.errorMessage ? (
          <p className="ui-inline-error">
            {zh.tasks.errorLabel}：{task.errorMessage}
          </p>
        ) : null}
        {task.logs.length > 0 ? (
          <pre className="ui-code">{task.logs.join('\n')}</pre>
        ) : (
          <p className="ui-muted">{zh.tasks.noLogs}</p>
        )}
      </Stack>
    </Card>
  );
}

/**
 * 顶栏任务入口 + 任务抽屉（B3 + #254 批量升级队列）。
 *
 * 节点上下文展示快照任务；有批量 Agent 升级队列时在全局和节点路由均展示队列进度与停止操作。
 */
export function TaskCenter() {
  const hubChannels = useOptionalHubChannelsContext();
  const batchUpgrade = useOptionalBatchAgentUpgrade();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [open, setOpen] = useState(false);

  const hubId = hubChannels?.hubId ?? '';
  const view = hubChannels
    ? deriveTaskCenter({ snapshot: hubChannels.live.snapshot, status: hubChannels.live.status })
    : null;
  const batchProgress = batchUpgrade?.progress ?? null;
  const batchRunning = batchProgress?.state === 'running' ? 1 : 0;
  const runningCount = (view?.running ?? 0) + batchRunning;

  // 切节点或换页时收起，避免 shell 抽屉叠在页面抽屉上（全页唯一抽屉）。
  useEffect(() => {
    setOpen(false);
  }, [hubId, pathname]);

  if (!hubChannels && !batchProgress) return null;

  const context = view?.agentVersion
    ? `${zh.tasks.subtitle} · Agent ${view.agentVersion}`
    : zh.tasks.subtitle;

  return (
    <>
      <button
        type="button"
        className="ui-task-pill ui-task-pill-btn"
        aria-label={zh.tasks.entry}
        onClick={() => setOpen(true)}
      >
        {runningCount > 0 ? <StatusDot tone="info" pulse /> : null}
        {runningCount > 0 ? fmt(zh.tasks.running, { count: runningCount }) : zh.tasks.entry}
      </button>
      <Drawer open={open} title={zh.tasks.title} context={context} onClose={() => setOpen(false)}>
        <Stack gap={3}>
          {batchProgress && batchUpgrade ? (
            <BatchUpgradeTaskCard
              progress={batchProgress}
              stopRequested={batchUpgrade.stopRequested}
              onStop={batchUpgrade.stop}
              onClear={batchUpgrade.clear}
            />
          ) : null}
          {view ? (
            <>
              {view.kind === 'loading' && !batchProgress ? (
                <EmptyState icon="activity" title={zh.tasks.loading} description={zh.tasks.loadingHint} />
              ) : null}
              {view.kind === 'offline' && !batchProgress ? (
                <EmptyState icon="activity" title={zh.tasks.offline} description={zh.tasks.offlineHint} />
              ) : null}
              {view.kind === 'legacy' && !batchProgress ? (
                <EmptyState icon="box" title={zh.tasks.legacy} description={zh.tasks.legacyHint} />
              ) : null}
              {view.kind === 'empty' && !batchProgress ? (
                <EmptyState icon="activity" title={zh.tasks.empty} description={zh.tasks.emptyHint} />
              ) : null}
              {view.kind === 'ready' ? (
                <Stack gap={3}>
                  {view.truncated ? (
                    <p className="ui-muted">
                      {fmt(zh.tasks.truncated, { shown: view.items.length, total: view.total })}
                    </p>
                  ) : null}
                  {view.items.map((task) => (
                    <TaskCard key={task.id} task={task} />
                  ))}
                </Stack>
              ) : null}
            </>
          ) : null}
        </Stack>
      </Drawer>
    </>
  );
}
