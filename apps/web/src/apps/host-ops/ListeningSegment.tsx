import { toErrorText } from '../../i18n/errors';
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  HOST_OPS_TARGET_SELF,
  HostOpsQueryError,
  hostOpsQueryKey,
  hostOpsQueryOptions,
  normalizeListening,
  type HostOpsCatalogService,
  type HostOpsError,
  type HostOpsListeningItem,
  type HostOpsListeningScope,
} from '../../data/hostOps';
import type { OpenPortListeningItem } from '../../data/openPorts';
import { action } from '../../registry/actions';
import {
  Badge,
  Banner,
  Button,
  Card,
  Row,
  Stack,
  Table,
  Truncate,
  useToast,
  type ColumnDef,
  type Tone,
} from '../../ui';
import { fmt, zh } from '../../i18n/zh';
import {
  HostOpsErrorBanner,
  OfflineCacheNote,
  hostOpsOfflineEmpty,
  offlineRows,
} from './Common';

function scopeBadge(scope: HostOpsListeningScope): { tone: Tone; label: string } {
  if (scope === 'all') return { tone: 'ok', label: zh.hostOps.listening.scopeAll };
  if (scope === 'specific') return { tone: 'info', label: zh.hostOps.listening.scopeSpecific };
  return { tone: 'neutral', label: zh.hostOps.listening.scopeLoopback };
}

function toHostOpsError(error: unknown): HostOpsError | null {
  if (!error) return null;
  if (error instanceof HostOpsQueryError) return error.hostOpsError;
  return {
    code: 'request_failed',
    message: toErrorText(error, zh.errors.loadHint),
    details: null,
  };
}

function fallbackToItems(fallback: readonly OpenPortListeningItem[]): HostOpsListeningItem[] {
  return fallback.map((item) => ({
    proto: item.proto,
    port: item.port,
    address: '*',
    addresses: ['*'],
    scope: 'all' as HostOpsListeningScope,
    pid: null,
    process: item.owner || '',
    user: '',
    cmdline: '',
    systemNoise: false,
  }));
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 退回 execCommand
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 网络监听列表（Hub 端口分段 & Peer 运维抽屉共用）：
 * - 经 khc-host 只读动词 `net.listen` 采集，自动合并 IPv4/IPv6 双栈；
 * - 默认过滤系统底层进程与 UDP 随机临时出站口，保留对日常运维有价值的业务端口；
 * - Peer 侧对外/全网卡 TCP 端口提供一键复制 `<peerIp>:<port>`，方便直接填到应用反代上游。
 */
export function ListeningSegment({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  disabled = false,
  hideRefresh = false,
  peerHost,
  fallbackListening,
  owningService,
  onManageService,
}: {
  hubId: string;
  target?: string;
  disabled?: boolean;
  hideRefresh?: boolean;
  peerHost?: string;
  fallbackListening?: readonly OpenPortListeningItem[];
  /** 监听进程所属的目录服务（ADR-0027）；查不到就不给「管理所属服务」。 */
  owningService?: (pid: number | null) => HostOpsCatalogService | null;
  onManageService?: (service: HostOpsCatalogService) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [showAll, setShowAll] = useState(false);
  const [search, setSearch] = useState('');

  const query = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'net.listen', {}),
    enabled: !disabled,
  });

  const error = query.isError ? toHostOpsError(query.error) : null;
  const legacyUnsupported =
    error?.code === 'E_UNKNOWN_VERB' || error?.code === 'E_SCRIPT_OLD';

  const normalized = useMemo(() => {
    if (query.data?.ok) return normalizeListening(query.data.data);
    if (legacyUnsupported && fallbackListening && fallbackListening.length > 0) {
      const items = fallbackToItems(fallbackListening);
      return {
        total: items.length,
        businessCount: items.length,
        hiddenNoiseCount: 0,
        items,
      };
    }
    return null;
  }, [query.data, legacyUnsupported, fallbackListening]);

  const allItems = normalized?.items;
  const noiseCount = normalized?.hiddenNoiseCount ?? 0;

  const filtered = useMemo(() => {
    if (!allItems) return undefined;
    const base = showAll ? allItems : allItems.filter((item) => !item.systemNoise);
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter((item) =>
      [
        String(item.port),
        item.proto,
        item.address,
        item.process,
        item.user,
        item.cmdline,
        item.pid ? String(item.pid) : '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [allItems, showAll, search]);

  const rows = offlineRows(disabled, filtered);

  const columns: ColumnDef<HostOpsListeningItem>[] = [
    {
      key: 'port',
      type: 'name',
      width: '126px',
      header: zh.hostOps.listening.colPort,
      value: (row) => `${row.proto.toUpperCase()}/${row.port}`,
      render: (row) => (
        <Row gap={1} align="center">
          <span className="mono">{row.port}</span>
          <Badge
            tone={row.proto === 'tcp' ? 'info' : 'neutral'}
            label={row.proto.toUpperCase()}
          />
        </Row>
      ),
    },
    {
      key: 'scope',
      type: 'status',
      width: '150px',
      header: zh.hostOps.listening.colScope,
      status: (row) => scopeBadge(row.scope),
      render: (row) => {
        const badge = scopeBadge(row.scope);
        return (
          <Stack gap={1}>
            <Badge tone={badge.tone} label={badge.label} />
            <span className="ui-field-help mono">{row.address}</span>
          </Stack>
        );
      },
    },
    {
      key: 'process',
      type: 'text',
      width: '170px',
      header: zh.hostOps.listening.colProcess,
      value: (row) => row.process || zh.hostOps.listening.unknownProcess,
      render: (row) => (
        <Stack gap={1}>
          <span>{row.process || zh.hostOps.listening.unknownProcess}</span>
          {row.pid || row.user ? (
            <span className="ui-field-help mono">
              {[row.pid ? `PID ${row.pid}` : '', row.user].filter(Boolean).join(' · ')}
            </span>
          ) : null}
        </Stack>
      ),
    },
    {
      key: 'cmdline',
      type: 'text',
      header: zh.hostOps.listening.colCmd,
      value: (row) => row.cmdline || '—',
      render: (row) =>
        row.cmdline ? (
          <span className="mono">
            <Truncate text={row.cmdline} />
          </span>
        ) : (
          <span className="ui-muted">—</span>
        ),
    },
    ...(peerHost
      ? [
          {
            key: 'actions',
            type: 'actions' as const,
            width: '96px',
            header: zh.hostOps.listening.colActions,
            render: (row: HostOpsListeningItem) => {
              if (row.proto !== 'tcp' || row.scope === 'loopback') return null;
              const targetAddr = `${peerHost}:${row.port}`;
              return (
                <span onClick={(event) => event.stopPropagation()}>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="copy"
                    label={zh.hostOps.listening.copyTarget}
                    onClick={() => {
                      void copyText(targetAddr).then((ok) => {
                        if (ok) {
                          toast.show({
                            message: fmt(zh.hostOps.listening.copiedTarget, { addr: targetAddr }),
                          });
                        }
                      });
                    }}
                  />
                </span>
              );
            },
          },
        ]
      : []),
    ...(onManageService ? [{ key: 'manage', type: 'actions' as const, header: '' }] : []),
  ];

  const refresh = () => {
    if (disabled) return;
    void queryClient.invalidateQueries({
      queryKey: hostOpsQueryKey(hubId, target, 'net.listen', {}),
    });
  };

  return (
    <Card
      title={zh.hostOps.listening.title}
      help={zh.hostOps.listening.summary}
      action={
        <Row gap={2} wrap>
          {noiseCount > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              label={
                showAll
                  ? zh.hostOps.listening.hideNoise
                  : fmt(zh.hostOps.listening.showAll, { count: String(noiseCount) })
              }
              onClick={() => setShowAll((prev) => !prev)}
            />
          ) : null}
          {!hideRefresh ? (
            <Button
              size="sm"
              icon="refresh"
              label={zh.common.refresh}
              loading={query.isFetching}
              disabled={disabled}
              onClick={refresh}
            />
          ) : null}
        </Row>
      }
    >
      <Stack gap={3}>
        <OfflineCacheNote disabled={disabled} updatedAt={query.dataUpdatedAt} />
        {legacyUnsupported ? (
          <Banner tone="info" title={zh.hostOps.listening.legacyHint} />
        ) : error ? (
          <HostOpsErrorBanner error={error} onRetry={disabled ? undefined : refresh} />
        ) : null}
        {!error || legacyUnsupported ? (
          <Table
            rows={rows}
            columns={columns}
            rowKey={(row) => `${row.proto}:${row.port}:${row.pid ?? row.process}:${row.address}`}
            objectLabel={zh.hostOps.listening.title}
            rowActions={
              onManageService
                ? (row) => (owningService?.(row.pid) ? [action('hostOps.svcManage')] : [])
                : undefined
            }
            onRowAction={(_ref, row) => {
              const service = owningService?.(row.pid);
              if (service) onManageService?.(service);
            }}
            search={
              (allItems && allItems.length > 5) || search.length > 0
                ? {
                    value: search,
                    onChange: setSearch,
                    placeholder: zh.hostOps.listening.searchPlaceholder,
                  }
                : undefined
            }
            empty={
              disabled && (!rows || rows.length === 0)
                ? hostOpsOfflineEmpty(zh.hostOps.listening.title)
                : search.trim()
                  ? {
                      icon: 'search',
                      title: zh.hostOps.listening.emptyFilteredTitle,
                      description: zh.hostOps.listening.emptyFilteredHint,
                    }
                  : {
                      icon: 'server',
                      title: zh.hostOps.listening.emptyTitle,
                      description: zh.hostOps.listening.emptyHint,
                    }
            }
          />
        ) : null}
      </Stack>
    </Card>
  );
}
