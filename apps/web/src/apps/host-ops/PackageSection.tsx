/**
 * 服务详情里的版本与升级（ADR-0028，仅 Caddy / cloudflared）。
 * 「检查更新」就地执行；升级和加源要确认，交给页面级确认框。
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  HOST_OPS_TARGET_SELF,
  HostOpsQueryError,
  callHostOpsTask,
  hostOpsQueryKey,
  hostOpsQueryOptions,
  isCatalogUnsupported,
  normalizePackageStatus,
  type HostOpsError,
  type HostOpsPackageStatus,
} from '../../data/hostOps';
import { formatAbsoluteTime } from '../../i18n/format';
import { fmt, zh } from '../../i18n/zh';
import { Button, KeyValue, Row, Stack } from '../../ui';
import { HostOpsErrorBanner } from './Common';

/** `apt-get update` 在小内存节点上可能要几分钟。 */
export const PKG_CHECK_TIMEOUT_MS = 300_000;

const LAST_RESULT = {
  pending: zh.hostOps.pkg.lastPending,
  ok: zh.hostOps.pkg.lastOk,
  restored: zh.hostOps.pkg.lastRestored,
  failed: zh.hostOps.pkg.lastFailed,
  'install-failed': zh.hostOps.pkg.lastInstallFailed,
} as const;

export function PackageSection({
  hubId,
  unit,
  writeBlock,
  onUpgrade,
  onAddRepo,
}: {
  hubId: string;
  unit: string;
  writeBlock?: string;
  onUpgrade: (pkg: HostOpsPackageStatus) => void;
  onAddRepo: () => void;
}) {
  const queryClient = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<HostOpsError | null>(null);
  const queryKey = hostOpsQueryKey(hubId, HOST_OPS_TARGET_SELF, 'pkg.status', { unit });
  const query = useQuery(hostOpsQueryOptions(hubId, HOST_OPS_TARGET_SELF, 'pkg.status', { unit }));
  const queryError = query.error instanceof HostOpsQueryError ? query.error.hostOpsError : null;
  // 旧 Agent 没有版本动词：整段不显示，列表页已经提示过升级 Agent。
  if (isCatalogUnsupported(queryError)) return null;
  const pkg = query.data ? normalizePackageStatus(query.data.data) : null;
  const error = checkError ?? queryError;

  const check = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await callHostOpsTask(hubId, HOST_OPS_TARGET_SELF, 'pkg.check', { unit }, {
        timeoutMs: PKG_CHECK_TIMEOUT_MS,
      });
      if (result.ok) queryClient.setQueryData(queryKey, result);
      else setCheckError(result.error);
    } finally {
      setChecking(false);
    }
  };

  const last = pkg?.lastUpgrade;
  return (
    <Stack gap={2}>
      {error ? (
        <HostOpsErrorBanner error={error} title={error.message} onRetry={() => void query.refetch()} />
      ) : null}
      {pkg ? (
        <>
          <KeyValue
            items={[
              { key: zh.hostOps.pkg.installed, value: pkg.installed || '—', mono: true },
              ...(pkg.supported && pkg.hasRepo
                ? [
                    {
                      key: zh.hostOps.pkg.candidate,
                      value: pkg.upgradable
                        ? pkg.candidate
                        : fmt(zh.hostOps.pkg.upToDate, { version: pkg.installed }),
                      mono: true,
                    },
                  ]
                : []),
              ...(last
                ? [
                    {
                      key: zh.hostOps.pkg.last,
                      value: `${fmt(zh.hostOps.pkg.lastLine, {
                        from: last.from,
                        to: last.to,
                        result: LAST_RESULT[last.state],
                      })} · ${formatAbsoluteTime(last.at)}`,
                      wrap: true,
                    },
                  ]
                : []),
            ]}
          />
          {!pkg.supported && pkg.reason ? <p className="ui-field-help">{pkg.reason}</p> : null}
          {pkg.supported && !pkg.hasRepo ? (
            <p className="ui-field-help">{zh.hostOps.pkg.noRepo}</p>
          ) : null}
          {pkg.checkWarning ? (
            <p className="ui-field-help">
              {fmt(zh.hostOps.pkg.checkWarning, { detail: pkg.checkWarning })}
            </p>
          ) : null}
          {pkg.supported ? (
            <Row gap={2} wrap>
              {pkg.canAddRepo ? (
                <Button
                  size="sm"
                  label={zh.hostOps.pkg.addRepo}
                  disabled={Boolean(writeBlock)}
                  disabledReason={writeBlock}
                  onClick={onAddRepo}
                />
              ) : null}
              {pkg.hasRepo ? (
                <Button
                  size="sm"
                  icon="refresh"
                  label={zh.hostOps.pkg.check}
                  loading={checking}
                  disabled={Boolean(writeBlock)}
                  disabledReason={writeBlock}
                  onClick={() => void check()}
                />
              ) : null}
              {pkg.upgradable ? (
                <Button
                  size="sm"
                  label={fmt(zh.hostOps.pkg.upgradeTo, { version: pkg.candidate })}
                  disabled={Boolean(writeBlock) || checking}
                  disabledReason={writeBlock}
                  onClick={() => onUpgrade(pkg)}
                />
              ) : null}
            </Row>
          ) : null}
        </>
      ) : null}
    </Stack>
  );
}
