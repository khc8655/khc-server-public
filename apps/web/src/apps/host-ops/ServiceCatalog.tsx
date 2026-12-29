/**
 * 主机服务目录（ADR-0027 第一期）：`svc.catalog` 的表格与展示口径。
 *
 * 能不能启停由 Agent 端判定（`canStart` / `canStop` / `stopBlockedReason`），
 * 这里只提供中文名称、状态文案和行内菜单，不另做一套规则。
 */
import { formatBytes } from '../../i18n/format';
import { zh } from '../../i18n/zh';
import {
  validateServiceUnit,
  type HostOpsCatalogService,
  type HostOpsPackageStatus,
  type HostOpsServiceGroup,
  type HostOpsServicePort,
} from '../../data/hostOps';
import { action, type ActionRef } from '../../registry/actions';
import { Table, Truncate, type ColumnDef, type TableEmpty, type Tone } from '../../ui';
import { HOST_GUIDE } from './serviceGuide';
import { serviceRowTone } from './serviceStatus';

export type ServiceView = 'managed' | 'common' | 'vendor' | 'slim';

export type CatalogCommandVerb = 'start' | 'stop' | 'restart' | 'reset-failed';

export type CatalogCommand =
  | { verb: CatalogCommandVerb; service: HostOpsCatalogService }
  | { verb: 'upgrade'; service: HostOpsCatalogService; pkg: HostOpsPackageStatus }
  | { verb: 'add-repo'; service: HostOpsCatalogService };

/** 表格「端口」列最多直接列出的个数，其余在详情里看。 */
const PORTS_SHOWN = 4;

const SERVICE_LABELS: Record<string, string> = {
  docker: 'Docker 容器引擎',
  containerd: 'containerd 容器运行时',
  nginx: 'Nginx Web 服务',
  apache2: 'Apache Web 服务',
  httpd: 'Apache Web 服务',
  mysql: 'MySQL 数据库',
  mariadb: 'MariaDB 数据库',
  postgresql: 'PostgreSQL 数据库',
  redis: 'Redis 缓存',
  'redis-server': 'Redis 缓存',
  fail2ban: 'Fail2ban 防暴力破解',
  'php-fpm': 'PHP-FPM',
  'wg-quick': 'WireGuard 接口',
};

/** 单元名 → 中文短标；模板实例（wg-quick@wg0）与带版本号的单元按族名匹配。 */
export function serviceLabel(unit: string): string | null {
  const name = unit.replace(/\.service$/, '').replace(/@.*$/, '');
  const family = /^php[\d.]*-fpm$/.test(name)
    ? 'php-fpm'
    : name.startsWith('postgresql')
      ? 'postgresql'
      : name;
  return SERVICE_LABELS[family] ?? HOST_GUIDE[family]?.shortLabel ?? null;
}

export function serviceStateLabel(active: string): string {
  if (active === 'active' || active === 'reloading') return zh.hostOps.svc.stateRunning;
  if (active === 'inactive') return zh.hostOps.svc.stateInactive;
  if (active === 'failed') return zh.hostOps.svc.stateFailed;
  if (active === 'activating') return zh.hostOps.svc.stateActivating;
  if (active === 'deactivating') return zh.hostOps.svc.stateDeactivating;
  return active;
}

export function serviceStateTone(service: HostOpsCatalogService): Tone {
  return serviceRowTone(service.unit, service.active);
}

export function autostartLabel(enabled: string): string {
  if (enabled === 'enabled' || enabled === 'enabled-runtime') return zh.hostOps.svc.autostartOn;
  if (enabled === 'disabled') return zh.hostOps.svc.autostartOff;
  if (enabled === 'static' || enabled === 'indirect') return zh.hostOps.svc.autostartStatic;
  if (enabled === 'masked' || enabled === 'masked-runtime') return zh.hostOps.svc.autostartMasked;
  return enabled || '—';
}

export function portLabel(port: HostOpsServicePort): string {
  return port.proto === 'udp' ? `${port.port}/udp` : String(port.port);
}

export function formatPorts(ports: readonly HostOpsServicePort[]): string {
  if (ports.length === 0) return '—';
  const labels = [...new Set(ports.map(portLabel))];
  const shown = labels.slice(0, PORTS_SHOWN).join(', ');
  return labels.length > PORTS_SHOWN ? `${shown} +${labels.length - PORTS_SHOWN}` : shown;
}

export function serviceKey(service: { unit: string; user?: string | null }): string {
  return service.user ? `${service.user}:${service.unit}` : service.unit;
}

export function viewForGroup(group: HostOpsServiceGroup): 'managed' | 'common' {
  return group === 'common' ? 'common' : 'managed';
}

export function findServiceByPid(
  services: readonly HostOpsCatalogService[],
  pid: number | null | undefined,
): HostOpsCatalogService | null {
  if (!pid) return null;
  return services.find((service) => service.pids.includes(pid)) ?? null;
}

export function ServiceCatalogTable({
  rows,
  isSelf,
  disabled,
  writeBlock,
  busyKey,
  openRowKey,
  onOpen,
  onLogs,
  onCommand,
  empty,
}: {
  rows: HostOpsCatalogService[] | undefined;
  /** 启停与清除失败状态只在 Hub 本机提供（Agent PEER_SAFE_WRITE_VERBS 不含这些动词）。 */
  isSelf: boolean;
  disabled: boolean;
  writeBlock: string | undefined;
  busyKey: string | null;
  openRowKey?: string;
  onOpen?: (service: HostOpsCatalogService) => void;
  onLogs: (service: HostOpsCatalogService) => void;
  onCommand: (command: CatalogCommand) => void;
  empty: TableEmpty;
}) {
  const columns: ColumnDef<HostOpsCatalogService>[] = [
    {
      key: 'unit',
      type: 'name',
      width: '30%',
      header: zh.hostOps.svc.unit,
      value: (service) => service.unit,
      dot: serviceStateTone,
      narrow: (service) => serviceLabel(service.unit),
      render: (service) => {
        const sub = serviceLabel(service.unit) ?? service.description;
        return (
          <span className="ui-cell-stack">
            <span className="ui-cell-main">
              <span className={`ui-dot ui-dot-${serviceStateTone(service)}`} aria-hidden="true" />
              <span className="ui-cell-name">
                <Truncate text={service.unit} />
              </span>
            </span>
            {sub ? (
              <span className="ui-cell-sub">
                <Truncate text={sub} />
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: 'state',
      type: 'status',
      header: zh.fields.status,
      status: (service) =>
        busyKey === serviceKey(service)
          ? { tone: 'info', label: zh.hostOps.svc.stateBusy, pulse: true }
          : { tone: serviceStateTone(service), label: serviceStateLabel(service.active) },
    },
    {
      key: 'ports',
      type: 'mono',
      header: zh.hostOps.svc.colPorts,
      truncate: 'end',
      value: (service) => formatPorts(service.ports),
    },
    {
      key: 'memory',
      type: 'mono',
      header: zh.hostOps.svc.colMemory,
      priority: 'low',
      value: (service) =>
        service.memoryBytes !== null && service.active === 'active'
          ? formatBytes(service.memoryBytes)
          : '—',
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const rowActions = (service: HostOpsCatalogService): ActionRef[] => [
    action('hostOps.svcLogs'),
    ...(isSelf && service.canStart ? [action('hostOps.svcStart')] : []),
    // 停不了的运行中单元仍列出「停止」，置灰并给原因（控制通道单元）。
    ...(isSelf && (service.canStop || service.stopBlockedReason)
      ? [action('hostOps.svcStop')]
      : []),
    action('hostOps.svcRestart'),
    ...(isSelf && service.active === 'failed' ? [action('hostOps.svcResetFailed')] : []),
  ];

  const disabledReason = (ref: ActionRef, service: HostOpsCatalogService): string | undefined => {
    if (disabled) return zh.channels.controlFailed;
    if (ref.id === 'hostOps.svcLogs') {
      return service.canLogs && validateServiceUnit(service.unit) !== 'protected'
        ? undefined
        : zh.hostOps.svc.protectedUnit;
    }
    if (writeBlock) return writeBlock;
    if (busyKey) return zh.hostOps.svc.busy;
    if (validateServiceUnit(service.unit) === 'protected') return zh.hostOps.svc.protectedUnit;
    if (ref.id === 'hostOps.svcStop') return service.stopBlockedReason ?? undefined;
    if (ref.id === 'hostOps.svcRestart' && !service.canRestart) return zh.hostOps.svc.protectedUnit;
    return undefined;
  };

  return (
    <Table
      rows={rows}
      columns={columns}
      rowKey={serviceKey}
      objectLabel={zh.hostOps.services}
      openRowKey={openRowKey}
      onRowOpen={onOpen}
      rowActions={rowActions}
      rowActionDisabled={disabledReason}
      onRowAction={(ref, service) => {
        if (ref.id === 'hostOps.svcLogs') onLogs(service);
        else if (ref.id === 'hostOps.svcStart') onCommand({ verb: 'start', service });
        else if (ref.id === 'hostOps.svcStop') onCommand({ verb: 'stop', service });
        else if (ref.id === 'hostOps.svcRestart') onCommand({ verb: 'restart', service });
        else onCommand({ verb: 'reset-failed', service });
      }}
      empty={empty}
    />
  );
}
