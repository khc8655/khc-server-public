import { fmt, zh } from '../i18n/zh';
import { taskStateLabel } from '../data/tasks';
import type { LogLine } from '../ui/log';
import { Badge, Card, LogViewer, ProgressBar, Stack, Steps } from '../ui';
import type { StepItem } from '../ui/steps';
import type { AgentTask } from '@khc/contracts';

function detectLevel(line: string): LogLine['level'] {
  if (/\b(error|fatal|failed)\b/i.test(line)) return 'error';
  if (/\b(warn|warning)\b/i.test(line)) return 'warn';
  if (/\b(ok|done|success|succeeded)\b/i.test(line)) return 'ok';
  return 'info';
}

function stateBadge(state: AgentTask['state']) {
  const label = taskStateLabel(state);
  if (state === 'done') return { tone: 'ok' as const, label };
  if (state === 'error') return { tone: 'danger' as const, label };
  if (state === 'canceled') return { tone: 'neutral' as const, label };
  if (state === 'running') return { tone: 'info' as const, label };
  return { tone: 'neutral' as const, label };
}

/** 任务视图：标题 + 状态 + 进度 + 步骤 + 实时日志（ui-spec §5.5）。 */
export function TaskView({ task }: { task: AgentTask }) {
  const badge = stateBadge(task.state);
  const done = task.state === 'done';
  const failed = task.state === 'error';
  const running = task.state === 'running' || task.state === 'pending';
  const steps: StepItem[] = [
    {
      label: badge.label,
      state: done ? 'done' : failed ? 'failed' : running ? 'running' : 'todo',
    },
  ];
  const logs: LogLine[] = (task.logs ?? []).map((line, index) => ({
    id: String(index),
    level: detectLevel(line),
    text: line,
  }));

  return (
    <Card title={fmt(zh.apps.taskTitle, { id: task.id })} action={<Badge tone={badge.tone} label={badge.label} />}>
      <Stack gap={3}>
        <ProgressBar
          value={task.progress ?? 0}
          tone={failed ? 'danger' : done ? 'ok' : 'accent'}
          label={fmt(zh.tasks.progress, { progress: task.progress ?? 0 })}
        />
        <Steps items={steps} />
        <LogViewer lines={logs} />
      </Stack>
    </Card>
  );
}
