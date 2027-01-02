/**
 * 云厂商预装组件（ADR-0029，仅 Hub 本机）：停用可恢复，卸载不可恢复。
 * 能做什么、用哪种途径卸载都由节点判定；这里只给名称和去掉后的影响。
 * 表里只列能停用、启用或卸载的组件；检测到但面板操作不了的，在表下写明原因。
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  HOST_OPS_TARGET_SELF,
  callHostOpsTask,
  type HostOpsError,
  type HostOpsVendorComponent,
} from '../../data/hostOps';
import { fmt, zh } from '../../i18n/zh';
import { ConfirmAction } from '../../patterns';
import { action, type ActionRef } from '../../registry/actions';
import { Table, useToast, type ColumnDef, type TableEmpty } from '../../ui';

const VENDOR_TASK_TIMEOUT_MS = 480_000;

interface VendorText {
  name: string;
  effect: string;
  /** 有没有在真实节点上跑过停用与卸载。 */
  verified?: boolean;
}

const TEXT = zh.hostOps.vendor.components as Record<string, VendorText>;

function vendorText(id: string): VendorText {
  return TEXT[id] ?? { name: id, effect: '—' };
}

function operable(item: HostOpsVendorComponent): boolean {
  return item.canDisable || item.canEnable || item.uninstallMethod !== null;
}

function statusOf(item: HostOpsVendorComponent) {
  if (item.running) return { tone: 'ok' as const, label: zh.hostOps.svc.stateRunning };
  const disabled = item.units.length > 0 && item.units.every((unit) => unit.enabled === 'disabled');
  return {
    tone: 'neutral' as const,
    label: disabled ? zh.hostOps.svc.stateStopped : zh.hostOps.vendor.notRunning,
  };
}

function uninstallBody(item: HostOpsVendorComponent): string {
  const text = vendorText(item.id);
  const targets = item.uninstallTargets.join('、');
  const how =
    item.uninstallMethod === 'snap'
      ? fmt(zh.hostOps.vendor.viaSnap, { targets })
      : item.uninstallMethod === 'apt'
        ? fmt(zh.hostOps.vendor.viaApt, { targets })
        : fmt(zh.hostOps.vendor.viaScript, { targets });
  return `${text.effect}${how}${zh.hostOps.vendor.irreversible}${text.verified ? '' : zh.hostOps.vendor.unverified}`;
}

export function VendorComponentsTable({
  hubId,
  rows,
  disabled,
  writeBlock,
  empty,
  onError,
  onChanged,
}: {
  hubId: string;
  rows: HostOpsVendorComponent[] | undefined;
  disabled: boolean;
  writeBlock: string | undefined;
  empty: TableEmpty;
  onError: (error: HostOpsError | null) => void;
  onChanged: () => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [disableTarget, setDisableTarget] = useState<HostOpsVendorComponent | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<HostOpsVendorComponent | null>(null);
  const toast = useToast();
  const queryClient = useQueryClient();
  const actionable = rows?.filter(operable);
  const inoperable = rows?.filter((item) => !operable(item)) ?? [];

  const run = async (
    item: HostOpsVendorComponent,
    verb: 'vendor.disable' | 'vendor.enable' | 'vendor.uninstall',
  ) => {
    const { name } = vendorText(item.id);
    setBusyId(item.id);
    onError(null);
    toast.show({ message: zh.hostOps.pkg.started });
    try {
      const result = await callHostOpsTask(
        hubId,
        HOST_OPS_TARGET_SELF,
        verb,
        verb === 'vendor.uninstall' ? { id: item.id, confirm: item.id } : { id: item.id },
        { timeoutMs: VENDOR_TASK_TIMEOUT_MS },
      );
      if (!result.ok) {
        onError(result.error);
        return;
      }
      // 以节点回读为准：命令成功不代表组件真的停了。
      const data = (result.data ?? {}) as { present?: boolean; running?: boolean; processes?: string[] };
      const leftover =
        verb === 'vendor.uninstall' ? data.present === true : verb === 'vendor.disable' && data.running === true;
      if (leftover) {
        onError({
          code: 'E_INVALID',
          message: fmt(
            verb === 'vendor.uninstall' ? zh.hostOps.vendor.stillPresent : zh.hostOps.vendor.stillRunning,
            { name, processes: (data.processes ?? []).join('、') || '—' },
          ),
          details: null,
        });
        return;
      }
      const done =
        verb === 'vendor.uninstall'
          ? zh.hostOps.vendor.uninstalled
          : verb === 'vendor.enable'
            ? zh.hostOps.svc.enabled
            : zh.hostOps.svc.disabled;
      toast.show({ message: fmt(done, { name, unit: name }) });
    } finally {
      setBusyId(null);
      await queryClient.invalidateQueries({
        queryKey: ['hubs', hubId, 'host-ops', HOST_OPS_TARGET_SELF, 'vendor.list'],
      });
      await onChanged();
    }
  };

  const columns: ColumnDef<HostOpsVendorComponent>[] = [
    {
      key: 'name',
      type: 'name',
      width: '22%',
      header: zh.hostOps.vendor.colName,
      value: (item) => vendorText(item.id).name,
    },
    {
      key: 'state',
      type: 'status',
      width: '96px',
      header: zh.fields.status,
      status: (item) =>
        busyId === item.id
          ? { tone: 'info', label: zh.hostOps.svc.stateBusy, pulse: true }
          : statusOf(item),
    },
    {
      key: 'units',
      type: 'mono',
      truncate: 'end',
      priority: 'low',
      width: '18%',
      header: zh.hostOps.vendor.colUnits,
      value: (item) =>
        (item.units.length > 0 ? item.units.map((unit) => unit.unit) : item.processes).join(', ') || '—',
    },
    {
      key: 'effect',
      type: 'text',
      header: zh.hostOps.vendor.colEffect,
      value: (item) => vendorText(item.id).effect,
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  return (
    <>
      <p className="ui-field-help">{zh.hostOps.vendor.summary}</p>
      <Table
        rows={actionable}
        columns={columns}
        rowKey={(item) => item.id}
        objectLabel={zh.hostOps.vendor.tab}
        rowActions={(item): ActionRef[] => [
          ...(item.canDisable ? [action('hostOps.vendorDisable')] : []),
          ...(item.canEnable ? [action('hostOps.vendorEnable')] : []),
          ...(item.uninstallMethod ? [action('hostOps.vendorUninstall')] : []),
        ]}
        rowActionDisabled={() => {
          if (disabled) return zh.channels.controlFailed;
          if (writeBlock) return writeBlock;
          if (busyId) return zh.hostOps.svc.busy;
          return undefined;
        }}
        onRowAction={(ref, item) => {
          if (ref.id === 'hostOps.vendorDisable') setDisableTarget(item);
          else if (ref.id === 'hostOps.vendorEnable') void run(item, 'vendor.enable');
          else setUninstallTarget(item);
        }}
        empty={
          inoperable.length > 0 ? { ...empty, title: zh.hostOps.vendor.noneOperable } : empty
        }
      />
      {inoperable.map((item) => (
        <p className="ui-field-help" key={item.id}>
          {fmt(zh.hostOps.vendor.inoperable, {
            name: vendorText(item.id).name,
            reason: item.uninstallBlockedReason ?? zh.hostOps.svc.protectedUnit,
          })}
        </p>
      ))}
      {disableTarget ? (
        <ConfirmAction
          open
          action={action('hostOps.vendorDisable')}
          title={fmt(zh.hostOps.vendor.disableTitle, { name: vendorText(disableTarget.id).name })}
          body={`${vendorText(disableTarget.id).effect}${zh.hostOps.vendor.reversible}${
            vendorText(disableTarget.id).verified ? '' : zh.hostOps.vendor.unverified
          }`}
          confirmLabel={zh.hostOps.svc.disable}
          targetName={disableTarget.id}
          onCancel={() => setDisableTarget(null)}
          onConfirm={async () => {
            const item = disableTarget;
            setDisableTarget(null);
            void run(item, 'vendor.disable');
          }}
        />
      ) : null}
      {uninstallTarget ? (
        <ConfirmAction
          open
          action={action('hostOps.vendorUninstall')}
          title={fmt(zh.hostOps.vendor.uninstallTitle, { name: vendorText(uninstallTarget.id).name })}
          body={uninstallBody(uninstallTarget)}
          confirmLabel={zh.hostOps.vendor.uninstall}
          targetName={uninstallTarget.id}
          onCancel={() => setUninstallTarget(null)}
          onConfirm={async () => {
            const item = uninstallTarget;
            setUninstallTarget(null);
            void run(item, 'vendor.uninstall');
          }}
        />
      ) : null}
    </>
  );
}
