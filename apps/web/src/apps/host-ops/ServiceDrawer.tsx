/**
 * 服务详情（ADR-0027）：页面唯一抽屉里的状态、开机自启、端口、进程与最近日志。
 * 底部操作只发指令：抽屉先关闭，确认框由「服务」分段在页面级弹出（ui-guidelines §8.3）。
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  HOST_OPS_TARGET_SELF,
  HostOpsQueryError,
  hostOpsQueryOptions,
  isUpgradableUnit,
  normalizeCatalog,
  type HostOpsListeningScope,
} from '../../data/hostOps';
import { formatBytes } from '../../i18n/format';
import { zh } from '../../i18n/zh';
import { Button, Drawer, KeyValue, Row, Skeleton, Stack } from '../../ui';
import { HostOpsErrorBanner } from './Common';
import { PackageSection } from './PackageSection';
import { SvcLogsPanel } from './OpsSegments';
import {
  autostartLabel,
  portLabel,
  serviceKey,
  serviceLabel,
  serviceStateLabel,
  type CatalogCommand,
  type CatalogCommandVerb,
} from './ServiceCatalog';

const DRAWER_LOG_LINES = 50;

const SCOPE_LABELS: Record<HostOpsListeningScope, string> = {
  all: zh.hostOps.listening.scopeAll,
  specific: zh.hostOps.listening.scopeSpecific,
  loopback: zh.hostOps.listening.scopeLoopback,
};

export function ServiceDrawer({
  hubId,
  unit,
  user,
  context,
  controlPort,
  writeBlock,
  onClose,
  onCommand,
}: {
  hubId: string;
  unit: string;
  user?: string | null;
  context: string;
  controlPort?: number;
  writeBlock?: string;
  onClose: () => void;
  onCommand: (command: CatalogCommand) => void;
}) {
  const query = useQuery(
    hostOpsQueryOptions(
      hubId,
      HOST_OPS_TARGET_SELF,
      'svc.catalog',
      controlPort ? { controlPort } : {},
    ),
  );
  const service = useMemo(() => {
    if (!query.data) return undefined;
    const key = serviceKey({ unit, user });
    return normalizeCatalog(query.data.data).find((item) => serviceKey(item) === key) ?? null;
  }, [query.data, unit, user]);
  const error = query.error instanceof HostOpsQueryError ? query.error.hostOpsError : null;
  const label = serviceLabel(unit);

  const run = (verb: CatalogCommandVerb) => {
    if (!service) return;
    onClose();
    onCommand({ verb, service });
  };

  const footerButton = (
    verb: CatalogCommandVerb,
    text: string,
    variant: 'default' | 'danger' | 'primary',
    reason?: string,
  ) => (
    <Button
      label={text}
      variant={variant}
      disabled={Boolean(writeBlock ?? reason)}
      disabledReason={writeBlock ?? reason}
      onClick={() => run(verb)}
    />
  );

  return (
    <Drawer
      open
      title={unit}
      context={label ? `${context} · ${label}` : context}
      onClose={onClose}
      footer={
        <Row gap={2} wrap>
          <Button label={zh.common.close} onClick={onClose} />
          {service?.active === 'failed'
            ? footerButton('reset-failed', zh.hostOps.svc.resetFailedConfirm, 'default')
            : null}
          {service?.canStop || service?.stopBlockedReason
            ? footerButton('stop', zh.hostOps.svc.stop, 'danger', service.stopBlockedReason ?? undefined)
            : null}
          {service?.canRestart
            ? footerButton('restart', zh.hostOps.svc.restart, service.canStart ? 'default' : 'primary')
            : null}
          {service?.canStart ? footerButton('start', zh.hostOps.svc.start, 'primary') : null}
        </Row>
      }
    >
      <Stack gap={3}>
        {error ? <HostOpsErrorBanner error={error} onRetry={() => void query.refetch()} /> : null}
        {!service && query.isFetching ? (
          <Stack gap={2}>
            <Skeleton height={10} width="45%" />
            <Skeleton height={10} />
            <Skeleton height={10} width="70%" />
          </Stack>
        ) : null}
        {service === null ? <p className="ui-muted">{zh.hostOps.svc.detailMissing}</p> : null}
        {service ? (
          <>
            <KeyValue
              items={[
                {
                  key: zh.fields.status,
                  value: `${serviceStateLabel(service.active)}${service.sub ? ` (${service.sub})` : ''}`,
                },
                { key: zh.hostOps.svc.autostart, value: autostartLabel(service.enabled) },
                {
                  key: zh.hostOps.svc.colMemory,
                  value:
                    service.memoryBytes !== null && service.active === 'active'
                      ? formatBytes(service.memoryBytes)
                      : '—',
                },
                {
                  key: zh.hostOps.svc.detailPorts,
                  wrap: true,
                  value:
                    service.ports.length > 0
                      ? service.ports
                          .map((port) => `${portLabel(port)} ${SCOPE_LABELS[port.scope]}`)
                          .join('、')
                      : zh.hostOps.svc.noPorts,
                },
                ...(service.pids.length > 0
                  ? [{ key: zh.hostOps.svc.detailPids, value: service.pids.join(', '), mono: true, wrap: true }]
                  : []),
                ...(service.description
                  ? [{ key: zh.hostOps.svc.detailDesc, value: service.description, wrap: true }]
                  : []),
                ...(service.user
                  ? [{ key: zh.hostOps.process.user, value: service.user, mono: true }]
                  : []),
                ...(service.stopBlockedReason
                  ? [{ key: zh.hostOps.svc.detailStopBlocked, value: service.stopBlockedReason, wrap: true }]
                  : []),
              ]}
            />
            {isUpgradableUnit(unit) && !user ? (
              <PackageSection
                hubId={hubId}
                unit={unit}
                writeBlock={writeBlock}
                onUpgrade={(pkg) => {
                  onClose();
                  onCommand({ verb: 'upgrade', service, pkg });
                }}
                onAddRepo={() => {
                  onClose();
                  onCommand({ verb: 'add-repo', service });
                }}
              />
            ) : null}
            {service.canLogs ? (
              <SvcLogsPanel hubId={hubId} unit={unit} user={user} lines={DRAWER_LOG_LINES} />
            ) : null}
          </>
        ) : null}
      </Stack>
    </Drawer>
  );
}
