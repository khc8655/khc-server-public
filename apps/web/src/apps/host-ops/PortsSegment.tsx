import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { NodeOpenPortItem, NodeOpenPortProto } from '@khc/contracts';
import { updateHub } from '../../data/hubs';
import {
  buildOpenPortPoolStatus,
  mergeListeningIntoOpenPorts,
  normalizeOpenPortItems,
  parseOpenPortSpecs,
  type OpenPortListeningItem,
  type OpenPortPoolRow,
} from '../../data/openPorts';
import { hubQueryOptions, writeBackHub } from '../../data/queries';
import { toErrorText } from '../../i18n/errors';
import { fmt, zh } from '../../i18n/zh';
import { SaveBar } from '../../patterns';
import {
  Badge,
  Button,
  Card,
  Drawer,
  Field,
  InlineError,
  Row,
  Select,
  Stack,
  Table,
  TextInput,
  useToast,
  type ColumnDef,
} from '../../ui';

function protoLabel(proto: NodeOpenPortProto): string {
  if (proto === 'tcp') return zh.hostOps.portsPool.protoTcp;
  if (proto === 'udp') return zh.hostOps.portsPool.protoUdp;
  return zh.hostOps.portsPool.protoBoth;
}

function rowStatusBadge(row: OpenPortPoolRow): {
  tone: 'ok' | 'warn' | 'neutral';
  label: string;
} {
  if (row.status === 'free') {
    return { tone: 'ok', label: zh.hostOps.portsPool.statusFree };
  }
  if (row.status === 'mixed') {
    return {
      tone: 'warn',
      label: fmt(zh.hostOps.portsPool.statusMixed, {
        used: String(row.usedCount),
        free: String(row.freeCount),
      }),
    };
  }
  const owner = row.owners[0] ?? '—';
  return {
    tone: 'neutral',
    label: fmt(zh.hostOps.portsPool.statusUsed, { owner }),
  };
}

/**
 * 主机运维 → 端口池分段（可录入 VM 开放的直连同端口，非必选）。
 */
export function PortsSegment({
  hubId,
  listening,
  onOpenEdit,
}: {
  hubId: string;
  listening: readonly OpenPortListeningItem[];
  onOpenEdit: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const hubQuery = useQuery(hubQueryOptions(hubId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openPorts = hubQuery.data?.openPorts ?? [];
  const { rows, undeclaredListening } = useMemo(
    () => buildOpenPortPoolStatus(openPorts, listening),
    [openPorts, listening],
  );

  const savePool = async (nextItems: readonly NodeOpenPortItem[], successMessage: string) => {
    const normalized = normalizeOpenPortItems(nextItems);
    if (normalized.error) {
      setError(normalized.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await updateHub(hubId, { openPorts: normalized.items });
      writeBackHub(queryClient, updated);
      toast.show({ message: successMessage });
    } catch (err) {
      setError(toErrorText(err, zh.hostOps.portsPool.saveFailed));
    } finally {
      setBusy(false);
    }
  };

  const handleImportListening = async () => {
    const { next, addedCount } = mergeListeningIntoOpenPorts(openPorts, listening);
    if (addedCount === 0) {
      toast.show({ message: zh.hostOps.portsPool.importNone });
      return;
    }
    await savePool(
      next,
      fmt(zh.hostOps.portsPool.importDone, { count: String(addedCount) }),
    );
  };

  const columns: ColumnDef<OpenPortPoolRow>[] = [
    {
      key: 'port',
      type: 'mono',
      header: zh.hostOps.portsPool.colPort,
      value: (row) => row.item.port,
    },
    {
      key: 'proto',
      type: 'text',
      header: zh.hostOps.portsPool.colProto,
      value: (row) => protoLabel(row.item.proto),
    },
    {
      key: 'status',
      type: 'status',
      header: zh.hostOps.portsPool.colStatus,
      status: (row) => rowStatusBadge(row),
    },
    {
      key: 'note',
      type: 'text',
      header: zh.hostOps.portsPool.colNote,
      priority: 'low',
      value: (row) => row.item.note || '—',
    },
    {
      key: 'actions',
      type: 'actions',
      header: zh.hostOps.portsPool.colActions,
      render: (row) => (
        <Button
          size="sm"
          variant="ghost"
          label={zh.hostOps.portsPool.removeRow}
          disabled={busy}
          onClick={() => {
            const next = openPorts.filter((_, idx) => idx !== row.index);
            void savePool(next, zh.hostOps.portsPool.savedToast);
          }}
        />
      ),
    },
  ];

  return (
    <Stack gap={4}>
      <Card
        title={zh.hostOps.portsPool.title}
        action={
          <Row gap={2} wrap>
            <Button
              size="sm"
              icon="download"
              label={zh.hostOps.portsPool.importButton}
              disabled={busy || listening.length === 0}
              disabledReason={listening.length === 0 ? zh.hostOps.portsPool.importNone : undefined}
              onClick={() => void handleImportListening()}
            />
            <Button
              size="sm"
              variant="primary"
              icon="plus"
              label={
                openPorts.length > 0
                  ? zh.hostOps.portsPool.editButton
                  : zh.hostOps.portsPool.addButton
              }
              disabled={busy}
              onClick={onOpenEdit}
            />
          </Row>
        }
      >
        <Stack gap={3}>
          <span className="ui-field-help">{zh.hostOps.portsPool.summary}</span>
          {error ? <InlineError message={error} /> : null}
          <Table
            rows={hubQuery.isLoading && !hubQuery.data ? undefined : rows}
            columns={columns}
            rowKey={(row) => row.id}
            objectLabel={zh.hostOps.ports}
            onRowOpen={() => onOpenEdit()}
            empty={{
              icon: 'server',
              title: zh.hostOps.portsPool.emptyTitle,
              description: zh.hostOps.portsPool.emptyHint,
            }}
          />
        </Stack>
      </Card>

      {undeclaredListening.length > 0 ? (
        <Card title={zh.hostOps.portsPool.undeclaredTitle}>
          <Stack gap={2}>
            <span className="ui-field-help">{zh.hostOps.portsPool.undeclaredHint}</span>
            <Row gap={2} wrap>
              {undeclaredListening.map((item) => (
                <Badge
                  key={`${item.proto}:${item.port}`}
                  tone="neutral"
                  label={`${item.proto.toUpperCase()}/${item.port}${item.owner ? ` · ${item.owner}` : ''}`}
                />
              ))}
            </Row>
          </Stack>
        </Card>
      ) : null}
    </Stack>
  );
}

interface DraftPortRow {
  key: string;
  port: string;
  proto: NodeOpenPortProto;
  note: string;
}

function toDraftRows(items: readonly NodeOpenPortItem[]): DraftPortRow[] {
  return items.map((item, idx) => ({
    key: `port-${idx}-${item.port}-${item.proto}`,
    port: item.port,
    proto: item.proto,
    note: item.note,
  }));
}

export function PortsEditDrawer({
  open,
  hubId,
  hubName,
  openPorts,
  onClose,
}: {
  open: boolean;
  hubId: string;
  hubName: string;
  openPorts: readonly NodeOpenPortItem[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [rows, setRows] = useState<DraftPortRow[]>(() => toDraftRows(openPorts));
  const [batchInput, setBatchInput] = useState('');
  const [batchProto, setBatchProto] = useState<NodeOpenPortProto>('both');
  const [batchNote, setBatchNote] = useState('');
  const [batchError, setBatchError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const baselineSignature = useMemo(() => JSON.stringify(openPorts), [openPorts]);
  const draftAsItems = useMemo<NodeOpenPortItem[]>(
    () =>
      rows
        .filter((row) => row.port.trim().length > 0 || row.note.trim().length > 0)
        .map((row) => ({ port: row.port.trim(), proto: row.proto, note: row.note.trim() })),
    [rows],
  );
  const dirty = JSON.stringify(draftAsItems) !== baselineSignature;

  const protoOptions = [
    { value: 'both', label: zh.hostOps.portsPool.protoBoth },
    { value: 'tcp', label: zh.hostOps.portsPool.protoTcp },
    { value: 'udp', label: zh.hostOps.portsPool.protoUdp },
  ];

  const handleBatchAdd = () => {
    const parsed = parseOpenPortSpecs(batchInput, batchProto, batchNote);
    if (parsed.error) {
      setBatchError(parsed.error);
      return;
    }
    const merged = normalizeOpenPortItems([...draftAsItems, ...parsed.items]);
    if (merged.error) {
      setBatchError(merged.error);
      return;
    }
    setRows(toDraftRows(merged.items));
    setBatchInput('');
    setBatchNote('');
    setBatchError(null);
    setSaveError(null);
  };

  const handleDiscard = () => {
    setRows(toDraftRows(openPorts));
    setBatchInput('');
    setBatchNote('');
    setBatchError(null);
    setSaveError(null);
  };

  const handleSave = async () => {
    const normalized = normalizeOpenPortItems(draftAsItems);
    if (normalized.error) {
      setSaveError(normalized.error);
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateHub(hubId, { openPorts: normalized.items });
      writeBackHub(queryClient, updated);
      toast.show({ message: zh.hostOps.portsPool.savedToast });
      onClose();
    } catch (err) {
      setSaveError(toErrorText(err, zh.hostOps.portsPool.saveFailed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={zh.hostOps.portsPool.drawerTitle}
      context={fmt(zh.hostOps.portsPool.drawerContext, { hub: hubName })}
      dirty={dirty}
      onClose={onClose}
      footer={
        <SaveBar
          note={zh.hostOps.portsPool.saveNote}
          dirty={dirty}
          saving={saving}
          onDiscard={handleDiscard}
          onSave={() => void handleSave()}
        />
      }
    >
      <Stack gap={4}>
        <Card title={zh.hostOps.portsPool.quickInputLabel}>
          <Stack gap={3}>
            <Field
              id="ports-batch-input"
              label={zh.hostOps.portsPool.colPort}
              error={batchError ?? undefined}
            >
              <TextInput
                id="ports-batch-input"
                value={batchInput}
                mono
                placeholder={zh.hostOps.portsPool.quickInputPlaceholder}
                onChange={(value) => {
                  setBatchError(null);
                  setBatchInput(value);
                }}
              />
            </Field>
            <Row gap={2} wrap>
              <div style={{ flex: 1, minWidth: 120 }}>
                <Field id="ports-batch-proto" label={zh.hostOps.portsPool.quickProtoLabel}>
                  <Select
                    id="ports-batch-proto"
                    value={batchProto}
                    options={protoOptions}
                    onChange={(value) => setBatchProto(value as NodeOpenPortProto)}
                  />
                </Field>
              </div>
              <div style={{ flex: 2, minWidth: 160 }}>
                <Field id="ports-batch-note" label={zh.hostOps.portsPool.quickNoteLabel}>
                  <TextInput
                    id="ports-batch-note"
                    value={batchNote}
                    placeholder={zh.hostOps.portsPool.rowNotePlaceholder}
                    onChange={setBatchNote}
                  />
                </Field>
              </div>
            </Row>
            <Row gap={2}>
              <Button
                size="sm"
                icon="plus"
                label={zh.hostOps.portsPool.quickAddAction}
                disabled={!batchInput.trim() || saving}
                onClick={handleBatchAdd}
              />
            </Row>
          </Stack>
        </Card>

        <Stack gap={2}>
          {rows.map((row, index) => (
            <Row gap={2} key={row.key} align="center">
              <div style={{ flex: 2, minWidth: 120 }}>
                <TextInput
                  id={`port-row-spec-${index}`}
                  ariaLabel={zh.hostOps.portsPool.colPort}
                  value={row.port}
                  mono
                  placeholder={zh.hostOps.portsPool.rowPortPlaceholder}
                  onChange={(port) =>
                    setRows((prev) =>
                      prev.map((item, idx) => (idx === index ? { ...item, port } : item)),
                    )
                  }
                />
              </div>
              <div style={{ flex: 1, minWidth: 100 }}>
                <Select
                  id={`port-row-proto-${index}`}
                  ariaLabel={zh.hostOps.portsPool.colProto}
                  value={row.proto}
                  options={protoOptions}
                  onChange={(value) =>
                    setRows((prev) =>
                      prev.map((item, idx) =>
                        idx === index ? { ...item, proto: value as NodeOpenPortProto } : item,
                      ),
                    )
                  }
                />
              </div>
              <div style={{ flex: 2, minWidth: 120 }}>
                <TextInput
                  id={`port-row-note-${index}`}
                  ariaLabel={zh.hostOps.portsPool.colNote}
                  value={row.note}
                  placeholder={zh.hostOps.portsPool.rowNotePlaceholder}
                  onChange={(note) =>
                    setRows((prev) =>
                      prev.map((item, idx) => (idx === index ? { ...item, note } : item)),
                    )
                  }
                />
              </div>
              <Button
                label={zh.hostOps.portsPool.removeRow}
                icon="x"
                variant="ghost"
                size="sm"
                iconOnly
                onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== index))}
              />
            </Row>
          ))}
          <Row gap={2}>
            <Button
              size="sm"
              icon="plus"
              label={zh.hostOps.portsPool.rowAdd}
              disabled={rows.length >= 64}
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    key: `port-new-${Date.now()}-${prev.length}`,
                    port: '',
                    proto: 'both',
                    note: '',
                  },
                ])
              }
            />
          </Row>
        </Stack>

        {saveError ? <InlineError message={saveError} /> : null}
      </Stack>
    </Drawer>
  );
}
