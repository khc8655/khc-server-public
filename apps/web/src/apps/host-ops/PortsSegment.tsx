import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { NodeOpenPortItem, NodeOpenPortProto } from '@khc/contracts';
import { updateHub } from '../../data/hubs';
import {
  MAX_OPEN_PORTS,
  buildOpenPortPoolStatus,
  expandOpenPortItems,
  mergeListeningIntoOpenPorts,
  normalizeOpenPortItems,
  parseOpenPortSpecs,
  type OpenPortListeningItem,
  type OpenPortPoolRow,
} from '../../data/openPorts';
import { HOST_OPS_TARGET_SELF, type HostOpsCatalogService } from '../../data/hostOps';
import { hubQueryOptions, writeBackHub } from '../../data/queries';
import { toErrorText } from '../../i18n/errors';
import { fmt, zh } from '../../i18n/zh';
import { SaveBar } from '../../patterns';
import { ListeningSegment } from './ListeningSegment';
import { OpsPanel, OpsSection } from './Common';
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
 * 主机运维 → 端口池分段（可录入 VM 开放的直连端口，非必选）。
 */
export function PortsSegment({
  hubId,
  listening,
  disabled = false,
  onOpenEdit,
  owningService,
  onManageService,
}: {
  hubId: string;
  listening: readonly OpenPortListeningItem[];
  disabled?: boolean;
  onOpenEdit: () => void;
  owningService?: (pid: number | null) => HostOpsCatalogService | null;
  onManageService?: (service: HostOpsCatalogService) => void;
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
    const expanded = expandOpenPortItems(openPorts);
    const baseItems = expanded.error ? openPorts : expanded.items;
    const { next, addedCount } = mergeListeningIntoOpenPorts(baseItems, listening);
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
      type: 'name',
      width: '96px',
      header: zh.hostOps.portsPool.colPort,
      value: (row) => row.item.port,
      render: (row) => <span className="mono">{row.item.port}</span>,
    },
    {
      key: 'proto',
      type: 'text',
      width: '104px',
      header: zh.hostOps.portsPool.colProto,
      value: (row) => protoLabel(row.item.proto),
    },
    {
      key: 'status',
      type: 'status',
      width: '188px',
      header: zh.hostOps.portsPool.colStatus,
      status: (row) => rowStatusBadge(row),
    },
    {
      key: 'note',
      type: 'text',
      header: zh.hostOps.portsPool.colNote,
      value: (row) => row.item.note || '—',
    },
    {
      key: 'actions',
      type: 'actions',
      width: '88px',
      header: zh.hostOps.portsPool.colActions,
      render: (row) => (
        <span onClick={(event) => event.stopPropagation()}>
          <Button
            size="sm"
            variant="ghost"
            label={zh.hostOps.portsPool.removeRow}
            disabled={busy}
            onClick={() => {
              const next = rows.filter((item) => item.id !== row.id).map((item) => item.item);
              void savePool(next, zh.hostOps.portsPool.savedToast);
            }}
          />
        </span>
      ),
    },
  ];

  return (
    <OpsPanel title={zh.hostOps.ports}>
      <ListeningSegment
        hubId={hubId}
        target={HOST_OPS_TARGET_SELF}
        disabled={disabled}
        fallbackListening={listening}
        owningService={owningService}
        onManageService={onManageService}
      />

      <OpsSection
        title={zh.hostOps.portsPool.title}
        help={zh.hostOps.portsPool.summary}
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
      </OpsSection>

      {undeclaredListening.length > 0 ? (
        <OpsSection title={zh.hostOps.portsPool.undeclaredTitle} help={zh.hostOps.portsPool.undeclaredHint}>
          <Row gap={2} wrap>
            {undeclaredListening.map((item) => (
              <Badge
                key={`${item.proto}:${item.port}`}
                tone="neutral"
                label={`${item.proto.toUpperCase()}/${item.port}${item.owner ? ` · ${item.owner}` : ''}`}
              />
            ))}
          </Row>
        </OpsSection>
      ) : null}
    </OpsPanel>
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
  const initialExpanded = useMemo(() => {
    const expanded = expandOpenPortItems(openPorts);
    return expanded.error ? [...openPorts] : expanded.items;
  }, [openPorts]);
  const [rows, setRows] = useState<DraftPortRow[]>(() => toDraftRows(initialExpanded));
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [batchInput, setBatchInput] = useState('');
  const [batchProto, setBatchProto] = useState<NodeOpenPortProto>('both');
  const [batchNote, setBatchNote] = useState('');
  const [batchError, setBatchError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const baselineSignature = useMemo(() => JSON.stringify(initialExpanded), [initialExpanded]);
  const draftAsItems = useMemo<NodeOpenPortItem[]>(
    () =>
      rows
        .filter((row) => row.port.trim().length > 0 || row.note.trim().length > 0)
        .map((row) => ({ port: row.port.trim(), proto: row.proto, note: row.note.trim() })),
    [rows],
  );
  const dirty =
    JSON.stringify(draftAsItems) !== baselineSignature || batchInput.trim().length > 0;

  const protoOptions = [
    { value: 'both', label: zh.hostOps.portsPool.protoBoth },
    { value: 'tcp', label: zh.hostOps.portsPool.protoTcp },
    { value: 'udp', label: zh.hostOps.portsPool.protoUdp },
  ];

  const mergePendingInput = (): NodeOpenPortItem[] | null => {
    const parsed = parseOpenPortSpecs(batchInput, batchProto, batchNote);
    if (parsed.error) {
      setBatchError(parsed.error);
      return null;
    }
    const merged = normalizeOpenPortItems([...draftAsItems, ...parsed.items]);
    if (merged.error) {
      setBatchError(merged.error);
      return null;
    }
    return merged.items;
  };

  const handleBatchAdd = () => {
    const nextItems = mergePendingInput();
    if (!nextItems) return;
    setRows(toDraftRows(nextItems));
    setBatchInput('');
    setBatchNote('');
    setBatchError(null);
    setSaveError(null);
  };

  const handleDiscard = () => {
    setRows(toDraftRows(initialExpanded));
    setEditingKey(null);
    setBatchInput('');
    setBatchNote('');
    setBatchError(null);
    setSaveError(null);
  };

  const handleSave = async () => {
    let candidate = draftAsItems;
    if (batchInput.trim()) {
      const merged = mergePendingInput();
      if (!merged) return;
      candidate = merged;
    }
    const normalized = normalizeOpenPortItems(candidate);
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
        <section className="ui-drawer-section">
          <div className="ui-drawer-section-head">
            <h3 className="ui-drawer-section-title">{zh.hostOps.portsPool.quickInputLabel}</h3>
            <span className="ui-field-help">{`${rows.length} / ${MAX_OPEN_PORTS}`}</span>
          </div>
          <Field
            id="ports-batch-input"
            label={zh.hostOps.portsPool.colPort}
            error={batchError ?? undefined}
          >
            <div
              onKeyDown={(event) => {
                if (event.key === 'Enter' && batchInput.trim() && !saving) {
                  event.preventDefault();
                  handleBatchAdd();
                }
              }}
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
            </div>
          </Field>
          <div className="ui-drawer-grid-proto">
            <Field id="ports-batch-proto" label={zh.hostOps.portsPool.quickProtoLabel}>
              <Select
                id="ports-batch-proto"
                value={batchProto}
                options={protoOptions}
                onChange={(value) => setBatchProto(value as NodeOpenPortProto)}
              />
            </Field>
            <Field id="ports-batch-note" label={zh.hostOps.portsPool.quickNoteLabel}>
              <TextInput
                id="ports-batch-note"
                value={batchNote}
                placeholder={zh.hostOps.portsPool.rowNotePlaceholder}
                onChange={setBatchNote}
              />
            </Field>
          </div>
          <Row gap={2}>
            <Button
              size="sm"
              icon="plus"
              label={zh.hostOps.portsPool.quickAddAction}
              disabled={!batchInput.trim() || saving}
              onClick={handleBatchAdd}
            />
          </Row>
        </section>

        <section className="ui-drawer-section">
          <div className="ui-drawer-section-head">
            <h3 className="ui-drawer-section-title">
              {fmt(zh.hostOps.portsPool.listSectionTitle, { count: String(rows.length) })}
            </h3>
            {rows.length > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                label={zh.hostOps.portsPool.clearAllAction}
                disabled={saving}
                onClick={() => {
                  setRows([]);
                  setEditingKey(null);
                  setSaveError(null);
                }}
              />
            ) : null}
          </div>

          {rows.length === 0 ? (
            <span className="ui-field-help">{zh.hostOps.portsPool.emptyListHint}</span>
          ) : (
            <div className="ui-drawer-list">
              {rows.map((row, index) => {
                const editing = editingKey === row.key;
                return (
                  <div className="ui-drawer-list-row" key={row.key}>
                    <div className="ui-drawer-list-main">
                      <div className="ui-drawer-list-meta">
                        <span className="mono">{row.port}</span>
                        <Badge tone="neutral" label={protoLabel(row.proto)} />
                        <span className={row.note ? 'ui-drawer-list-note' : 'ui-muted'}>
                          {row.note || zh.hostOps.portsPool.emptyNote}
                        </span>
                      </div>
                      <div className="ui-drawer-list-actions">
                        <Button
                          label={
                            editing
                              ? zh.hostOps.portsPool.doneRow
                              : zh.hostOps.portsPool.editRow
                          }
                          variant="ghost"
                          size="sm"
                          disabled={saving}
                          onClick={() => setEditingKey(editing ? null : row.key)}
                        />
                        <Button
                          label={zh.hostOps.portsPool.removeRow}
                          icon="x"
                          variant="ghost"
                          size="sm"
                          iconOnly
                          disabled={saving}
                          onClick={() => {
                            if (editing) setEditingKey(null);
                            setRows((prev) => prev.filter((_, idx) => idx !== index));
                          }}
                        />
                      </div>
                    </div>
                    {editing ? (
                      <div className="ui-drawer-grid-proto">
                        <Field id={`port-row-proto-${index}`} label={zh.hostOps.portsPool.colProto}>
                          <Select
                            id={`port-row-proto-${index}`}
                            ariaLabel={zh.hostOps.portsPool.colProto}
                            value={row.proto}
                            options={protoOptions}
                            onChange={(value) =>
                              setRows((prev) =>
                                prev.map((item, idx) =>
                                  idx === index
                                    ? { ...item, proto: value as NodeOpenPortProto }
                                    : item,
                                ),
                              )
                            }
                          />
                        </Field>
                        <Field id={`port-row-note-${index}`} label={zh.hostOps.portsPool.colNote}>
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
                        </Field>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {saveError ? <InlineError message={saveError} /> : null}
      </Stack>
    </Drawer>
  );
}
