/**
 * B3 任务快照：只从现有 10 秒快照派生，不发起请求。
 *
 * 四态（外加首帧读取中）：
 * - ready：有新 Agent 下发的任务摘要；
 * - empty：新 Agent 明确返回 0 个任务；
 * - legacy：旧 Agent 没有 `tasks` 字段；
 * - offline：没有可用快照（转发/直连失败或尚未拿到帧）。
 */
import type { AgentSnapshot, AgentTaskSummary, TaskState } from '@khc/contracts';
import type { SnapshotStatus } from './snapshot';
import { actions, type ActionId } from '../registry/actions';
import { zh } from '../i18n/zh';

const APP_DISPLAY_NAMES: Record<string, string> = {
  caddy: 'Caddy',
  'caddy-site': '站点',
  wireguard: 'WireGuard',
  'app-catalog': '应用目录',
  'port-forward': '端口转发',
  host_ops: '主机运维',
  'host-ops': '主机运维',
};

const ACTION_VERB_LABELS: Record<string, string> = {
  install: '安装',
  uninstall: '卸载',
  upgrade: '升级',
  reinstall: '重新安装',
  start: '启动',
  stop: '停止',
  restart: '重启',
  reload: '重载',
  apply: '应用配置',
  enable: '启用',
  disable: '停用',
  manifest_install: '安装应用',
  manifest_upgrade: '升级应用',
  manifest_uninstall: '卸载应用',
};

export function taskStateLabel(state: TaskState): string {
  if (state === 'done') return zh.status.done;
  if (state === 'error') return zh.status.error;
  if (state === 'canceled') return zh.status.canceled;
  if (state === 'running') return zh.status.running;
  return zh.status.pendingTask;
}

export function taskActionTitle(app: string, actionName: string): string {
  const appPrefix = app === 'wireguard' ? 'wg' : app;
  const candidate = `${appPrefix}.${actionName}` as ActionId;
  const meta = actions[candidate];
  const appLabel = APP_DISPLAY_NAMES[app] ?? app;
  const label = meta
    ? zh.actions[meta.label]
    : ACTION_VERB_LABELS[actionName] ?? actionName;
  return `${appLabel} · ${label}`;
}

export type TaskCenterKind = 'loading' | 'ready' | 'empty' | 'legacy' | 'offline';

export interface TaskCenterView {
  kind: TaskCenterKind;
  items: AgentTaskSummary[];
  total: number;
  truncated: boolean;
  /** 进行中（pending + running）数量，用于顶栏徽标 */
  running: number;
  /** 旧 Agent 自报版本（可能为空） */
  agentVersion: string | null;
}

export function deriveTaskCenter(input: {
  snapshot: AgentSnapshot | null;
  status: SnapshotStatus;
}): TaskCenterView {
  const { snapshot, status } = input;
  const agentVersion = snapshot?.agent?.version ?? null;
  if (snapshot) {
    const tasks = snapshot.tasks;
    if (!tasks) {
      return { kind: 'legacy', items: [], total: 0, truncated: false, running: 0, agentVersion };
    }
    const running = tasks.items.filter(
      (task) => task.state === 'running' || task.state === 'pending',
    ).length;
    const kind: TaskCenterKind =
      tasks.items.length === 0 && tasks.total === 0 ? 'empty' : 'ready';
    return {
      kind,
      items: tasks.items,
      total: tasks.total,
      truncated: tasks.truncated,
      running,
      agentVersion,
    };
  }
  if (status === 'disabled' || status === 'live') {
    return { kind: 'loading', items: [], total: 0, truncated: false, running: 0, agentVersion };
  }
  return { kind: 'offline', items: [], total: 0, truncated: false, running: 0, agentVersion };
}
