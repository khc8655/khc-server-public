import type { NodeOpenPortItem } from '@khc/contracts';
import { listAvailableOpenPorts } from '../data/openPorts';
import { fmt, zh } from '../i18n/zh';
import { Button, Link, Row } from '../ui';

export interface OpenPortPickerProps {
  hubId?: string;
  openPorts?: readonly NodeOpenPortItem[];
  proto: 'tcp' | 'udp';
  usedPorts?: readonly number[];
  currentPort?: number | null;
  minPort?: number;
  maxPort?: number;
  onSelect: (port: number) => void;
}

/**
 * 节点开放端口池的轻量选填条：在站点/应用/转发的监听端口输入框下方渲染空闲端口快捷按钮。
 */
export function OpenPortPicker({
  hubId,
  openPorts,
  proto,
  usedPorts = [],
  currentPort = null,
  minPort = 1,
  maxPort = 65535,
  onSelect,
}: OpenPortPickerProps) {
  const declared = openPorts ?? [];
  const opsPortsPath = hubId ? `/hubs/${encodeURIComponent(hubId)}/ops?seg=ports` : null;

  if (declared.length === 0) {
    if (!opsPortsPath) return null;
    return (
      <Row gap={2} wrap align="center">
        <span className="ui-field-help">{zh.sites.openPortPickerEmpty}</span>
        <Link to={opsPortsPath} label={zh.sites.openPortPickerManage} muted />
      </Row>
    );
  }

  const available = listAvailableOpenPorts({
    openPorts: declared,
    proto,
    usedPorts,
    minPort,
    maxPort,
    limit: 8,
  });

  if (available.length === 0) {
    return (
      <Row gap={2} wrap align="center">
        <span className="ui-field-help">
          {fmt(zh.sites.openPortPickerNoFree, { proto: proto.toUpperCase() })}
        </span>
        {opsPortsPath ? (
          <Link to={opsPortsPath} label={zh.sites.openPortPickerManage} muted />
        ) : null}
      </Row>
    );
  }

  return (
    <Row gap={2} wrap align="center">
      <span className="ui-field-help">{zh.sites.openPortPickerTitle}</span>
      {available.map((port) => (
        <Button
          key={port}
          size="sm"
          variant={currentPort === port ? 'primary' : 'default'}
          label={String(port)}
          onClick={() => onSelect(port)}
        />
      ))}
    </Row>
  );
}
