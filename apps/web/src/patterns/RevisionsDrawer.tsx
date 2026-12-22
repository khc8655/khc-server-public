import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppConfig, Revision } from '@khc/contracts';
import { rollbackApp } from '../data/apps';
import { revisionsQueryOptions, markAppConfigApplied, writeBackAppConfig } from '../data/queries';
import { action } from '../registry/actions';
import { ConfirmAction } from './ConfirmAction';
import { Badge, Banner, Drawer, Row, Stack, Table, useToast, type ColumnDef } from '../ui';
import { toErrorText } from '../i18n/errors';
import { fmt, zh } from '../i18n/zh';

export interface RevisionsDrawerProps {
  open: boolean;
  hubId: string;
  hubName: string;
  app: string;
  currentRev: number | null;
  appliedRev: number | null;
  onClose: () => void;
  onRolledBack?: (app: AppConfig) => void;
}

/**
 * 共享版本历史抽屉 + 回滚 L2 确认（#251）。
 *
 * 抽屉与确认框互斥打开，遵守「抽屉内不弹 Dialog」规范。
 */
export function RevisionsDrawer({
  open,
  hubId,
  hubName,
  app,
  currentRev,
  appliedRev,
  onClose,
  onRolledBack,
}: RevisionsDrawerProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [rollbackRev, setRollbackRev] = useState<number | null>(null);

  const revisionsQuery = useQuery({
    ...revisionsQueryOptions(hubId, app),
    enabled: open,
  });

  const columns: ColumnDef<Revision>[] = [
    {
      key: 'rev',
      type: 'number',
      header: zh.apps.colVersion,
      value: (rev) => rev.rev,
      render: (rev) => (
        <Row gap={1} align="center" wrap>
          <span className="num">v{rev.rev}</span>
          {rev.rev === currentRev ? <Badge tone="info" label={zh.apps.revCurrentTag} /> : null}
          {rev.rev === appliedRev ? <Badge tone="ok" label={zh.apps.revAppliedTag} /> : null}
        </Row>
      ),
    },
    {
      key: 'note',
      type: 'text',
      header: zh.apps.colNote,
      value: (rev) => rev.note ?? '—',
    },
    {
      key: 'time',
      type: 'time',
      header: zh.apps.colTime,
      value: (rev) => rev.createdAt,
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  return (
    <>
      <Drawer
        open={open && rollbackRev === null}
        title={zh.apps.tabsHistory}
        context={hubName}
        onClose={onClose}
      >
        <Stack gap={3}>
          {revisionsQuery.error ? (
            <Banner
              tone="danger"
              title={zh.apps.historyLoadError}
              description={toErrorText(revisionsQuery.error, zh.errors.loadHint)}
            />
          ) : (
            <Table
              rows={revisionsQuery.isLoading ? undefined : (revisionsQuery.data ?? [])}
              columns={columns}
              rowKey={(rev) => String(rev.rev)}
              objectLabel={zh.apps.tabsHistory}
              empty={{
                icon: 'box',
                title: zh.apps.historyEmpty,
                description: zh.apps.historyEmptyHint,
              }}
              rowActions={(rev) => (rev.rev === currentRev ? [] : [action('app.rollback')])}
              onRowAction={(_ref, rev) => setRollbackRev(rev.rev)}
            />
          )}
        </Stack>
      </Drawer>

      {rollbackRev !== null ? (
        <ConfirmAction
          open
          action={action('app.rollback')}
          title={fmt(zh.apps.rollbackTitle, { rev: rollbackRev })}
          body={zh.apps.rollbackBody}
          confirmLabel={zh.apps.rollbackConfirm}
          onCancel={() => setRollbackRev(null)}
          onConfirm={async () => {
            const result = await rollbackApp(hubId, app, rollbackRev);
            writeBackAppConfig(queryClient, hubId, result.app);
            if (result.appliedRev !== null) {
              markAppConfigApplied(queryClient, hubId, app);
            }
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', app] }),
              queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', app, 'revisions'] }),
              queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
            ]);
            onRolledBack?.(result.app);
            toast.show({ message: fmt(zh.apps.rolledBackToast, { rev: rollbackRev }) });
            setRollbackRev(null);
            onClose();
          }}
        />
      ) : null}
    </>
  );
}
