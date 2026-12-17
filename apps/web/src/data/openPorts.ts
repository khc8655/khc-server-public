import {
  nodeOpenPortItemSchema,
  nodeOpenPortSpecSchema,
  type NodeOpenPortItem,
  type NodeOpenPortProto,
  type PortEntry,
} from '@khc/contracts';
import type { ListeningPort } from './services';
import { zh } from '../i18n/zh';

export const MAX_OPEN_PORTS = 256;

export interface OpenPortListeningItem {
  port: number;
  proto: 'tcp' | 'udp';
  owner: string;
}

export interface OpenPortPoolRow {
  id: string;
  index: number;
  item: NodeOpenPortItem;
  status: 'free' | 'used' | 'mixed';
  owners: string[];
  usedCount: number;
  totalCount: number;
  freeCount: number;
}

export interface OpenPortPoolStatus {
  rows: OpenPortPoolRow[];
  undeclaredListening: OpenPortListeningItem[];
}

export function portSpecBounds(spec: string): { start: number; end: number } | null {
  const parsed = nodeOpenPortSpecSchema.safeParse(spec.trim());
  if (!parsed.success) return null;
  const [startRaw, endRaw] = parsed.data.split('-');
  const start = Number(startRaw);
  const end = endRaw === undefined ? start : Number(endRaw);
  return { start, end };
}

export function normalizeListeningProto(raw: string): 'tcp' | 'udp' | null {
  const lower = raw.trim().toLowerCase();
  if (lower === 'tcp' || lower === 'tcp6') return 'tcp';
  if (lower === 'udp' || lower === 'udp6') return 'udp';
  return null;
}

function isLoopbackBind(address?: string): boolean {
  if (!address) return false;
  const clean = address.trim().toLowerCase();
  return (
    clean === 'localhost' ||
    clean === '::1' ||
    clean === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)
  );
}

/** 合并 Agent `/state.ports` 与快照 `metrics.listening` 为去重后的非回环监听清单。 */
export function collectListeningItems(
  statePorts: readonly PortEntry[] = [],
  metricsListening: readonly ListeningPort[] = [],
): OpenPortListeningItem[] {
  const byKey = new Map<string, OpenPortListeningItem>();
  const add = (port: number, protoRaw: string, ownerRaw?: string | null, address?: string) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    if (isLoopbackBind(address)) return;
    const proto = normalizeListeningProto(protoRaw);
    if (!proto) return;
    const key = `${proto}:${port}`;
    const owner = (ownerRaw ?? '').trim();
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { port, proto, owner });
    } else if (!prev.owner && owner) {
      prev.owner = owner;
    }
  };
  for (const item of statePorts) {
    add(item.port, item.proto, item.app);
  }
  for (const item of metricsListening) {
    add(item.port, item.proto, item.process, item.address);
  }
  return Array.from(byKey.values()).sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
}

export function specMatchesProto(specProto: NodeOpenPortProto, target: 'tcp' | 'udp'): boolean {
  return specProto === 'both' || specProto === target;
}

export function isPortCoveredByItems(
  port: number,
  proto: 'tcp' | 'udp',
  items: readonly NodeOpenPortItem[],
): boolean {
  for (const item of items) {
    if (!specMatchesProto(item.proto, proto)) continue;
    const bounds = portSpecBounds(item.port);
    if (bounds && port >= bounds.start && port <= bounds.end) return true;
  }
  return false;
}

export function parseOpenPortSpecs(
  rawInput: string,
  proto: NodeOpenPortProto,
  note = '',
): { items: NodeOpenPortItem[]; error: string | null } {
  const tokens = rawInput
    .split(/[,，\s;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { items: [], error: zh.hostOps.portsPool.quickInputInvalid };
  }
  const cleanNote = note.trim().slice(0, 64);
  const items: NodeOpenPortItem[] = [];
  for (const token of tokens) {
    const parsed = nodeOpenPortSpecSchema.safeParse(token);
    if (!parsed.success) {
      return { items: [], error: zh.hostOps.portsPool.quickInputInvalid };
    }
    const [s, e] = parsed.data.split('-').map(Number);
    const start = s ?? 0;
    const end = e ?? start;
    const count = end - start + 1;
    if (count > MAX_OPEN_PORTS || items.length + count > MAX_OPEN_PORTS) {
      return { items: [], error: zh.hostOps.portsPool.limitExceeded };
    }
    for (let port = start; port <= end; port += 1) {
      items.push({
        port: String(port),
        proto,
        note: cleanNote,
      });
    }
  }
  return { items, error: null };
}

export function expandOpenPortItems(
  items: readonly NodeOpenPortItem[],
): { items: NodeOpenPortItem[]; error: string | null } {
  const result: NodeOpenPortItem[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const parsed = nodeOpenPortItemSchema.safeParse({
      port: raw.port.trim(),
      proto: raw.proto,
      note: raw.note.trim(),
    });
    if (!parsed.success) {
      return {
        items: [],
        error: parsed.error.issues[0]?.message ?? zh.hostOps.portsPool.quickInputInvalid,
      };
    }
    const bounds = portSpecBounds(parsed.data.port);
    const start = bounds ? bounds.start : Number(parsed.data.port);
    const end = bounds ? bounds.end : start;
    const span = end - start + 1;
    if (span > MAX_OPEN_PORTS) {
      return { items: [], error: zh.hostOps.portsPool.limitExceeded };
    }
    for (let portNum = start; portNum <= end; portNum += 1) {
      const port = String(portNum);
      const key = `${port}::${parsed.data.proto}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (result.length >= MAX_OPEN_PORTS) {
        return { items: [], error: zh.hostOps.portsPool.limitExceeded };
      }
      result.push({
        port,
        proto: parsed.data.proto,
        note: parsed.data.note,
      });
    }
  }
  return { items: result, error: null };
}

export function normalizeOpenPortItems(
  items: readonly NodeOpenPortItem[],
): { items: NodeOpenPortItem[]; error: string | null } {
  return expandOpenPortItems(items);
}

export function mergeListeningIntoOpenPorts(
  existing: readonly NodeOpenPortItem[],
  listening: readonly OpenPortListeningItem[],
): { next: NodeOpenPortItem[]; addedCount: number } {
  const next = [...existing];
  const pendingByPort = new Map<number, { protos: Set<'tcp' | 'udp'>; owners: Set<string> }>();

  for (const item of listening) {
    if (isPortCoveredByItems(item.port, item.proto, existing)) continue;
    let bucket = pendingByPort.get(item.port);
    if (!bucket) {
      bucket = { protos: new Set(), owners: new Set() };
      pendingByPort.set(item.port, bucket);
    }
    bucket.protos.add(item.proto);
    if (item.owner) bucket.owners.add(item.owner);
  }

  let addedCount = 0;
  const sortedPorts = Array.from(pendingByPort.keys()).sort((a, b) => a - b);
  for (const port of sortedPorts) {
    if (next.length >= MAX_OPEN_PORTS) break;
    const bucket = pendingByPort.get(port)!;
    const proto: NodeOpenPortProto =
      bucket.protos.has('tcp') && bucket.protos.has('udp')
        ? 'both'
        : bucket.protos.has('udp')
          ? 'udp'
          : 'tcp';
    const note = Array.from(bucket.owners).join(' / ').slice(0, 64);
    next.push({ port: String(port), proto, note });
    addedCount += 1;
  }

  return { next, addedCount };
}

export function buildOpenPortPoolStatus(
  openPorts: readonly NodeOpenPortItem[],
  listening: readonly OpenPortListeningItem[],
): OpenPortPoolStatus {
  const expanded = expandOpenPortItems(openPorts);
  const itemsToRender = expanded.error ? openPorts : expanded.items;
  const rows: OpenPortPoolRow[] = itemsToRender.map((item, index) => {
    const bounds = portSpecBounds(item.port);
    if (!bounds) {
      return {
        id: `${item.port}:${item.proto}:${index}`,
        index,
        item,
        status: 'free',
        owners: [],
        usedCount: 0,
        totalCount: 0,
        freeCount: 0,
      };
    }
    const totalCount = bounds.end - bounds.start + 1;
    const usedPorts = new Set<number>();
    const owners = new Set<string>();
    for (const live of listening) {
      if (!specMatchesProto(item.proto, live.proto)) continue;
      if (live.port >= bounds.start && live.port <= bounds.end) {
        usedPorts.add(live.port);
        if (live.owner) owners.add(live.owner);
      }
    }
    const usedCount = usedPorts.size;
    const freeCount = Math.max(0, totalCount - usedCount);
    const status: OpenPortPoolRow['status'] =
      usedCount === 0 ? 'free' : freeCount === 0 ? 'used' : 'mixed';
    return {
      id: `${item.port}:${item.proto}:${index}`,
      index,
      item,
      status,
      owners: Array.from(owners),
      usedCount,
      totalCount,
      freeCount,
    };
  });

  const undeclaredListening = listening.filter(
    (item) => !isPortCoveredByItems(item.port, item.proto, openPorts),
  );

  return { rows, undeclaredListening };
}

export function listAvailableOpenPorts(opts: {
  openPorts?: readonly NodeOpenPortItem[];
  proto: 'tcp' | 'udp';
  usedPorts?: ReadonlySet<number> | readonly number[];
  minPort?: number;
  maxPort?: number;
  limit?: number;
}): number[] {
  const openPorts = opts.openPorts ?? [];
  if (openPorts.length === 0) return [];
  const used =
    opts.usedPorts instanceof Set
      ? opts.usedPorts
      : new Set<number>(opts.usedPorts ?? []);
  const minPort = opts.minPort ?? 1;
  const maxPort = opts.maxPort ?? 65535;
  const limit = opts.limit ?? 8;
  const picked = new Set<number>();

  for (const item of openPorts) {
    if (!specMatchesProto(item.proto, opts.proto)) continue;
    const bounds = portSpecBounds(item.port);
    if (!bounds) continue;
    const start = Math.max(bounds.start, minPort);
    const end = Math.min(bounds.end, maxPort);
    if (start > end) continue;
    for (let port = start; port <= end; port += 1) {
      if (used.has(port)) continue;
      picked.add(port);
      if (picked.size >= limit * 4) break;
    }
  }

  return Array.from(picked).sort((a, b) => a - b).slice(0, limit);
}

export interface OpenPortOptionItem {
  value: string;
  label: string;
  description: string;
}

/** 列出端口池内全部可用空闲端口供下拉选择（不再截断为 8 个）。 */
export function listOpenPortOptions(opts: {
  openPorts?: readonly NodeOpenPortItem[];
  proto: 'tcp' | 'udp';
  usedPorts?: ReadonlySet<number> | readonly number[];
  minPort?: number;
  maxPort?: number;
  limit?: number;
}): OpenPortOptionItem[] {
  const openPorts = opts.openPorts ?? [];
  if (openPorts.length === 0) return [];
  const used =
    opts.usedPorts instanceof Set
      ? opts.usedPorts
      : new Set<number>(opts.usedPorts ?? []);
  const minPort = opts.minPort ?? 1;
  const maxPort = opts.maxPort ?? 65535;
  const limit = opts.limit ?? MAX_OPEN_PORTS;
  const noteByPort = new Map<number, string>();

  for (const item of openPorts) {
    if (!specMatchesProto(item.proto, opts.proto)) continue;
    const bounds = portSpecBounds(item.port);
    if (!bounds) continue;
    const start = Math.max(bounds.start, minPort);
    const end = Math.min(bounds.end, maxPort);
    if (start > end) continue;
    const note = item.note.trim();
    for (let port = start; port <= end; port += 1) {
      if (used.has(port)) continue;
      if (!noteByPort.has(port) || (note && !noteByPort.get(port))) {
        noteByPort.set(port, note);
      }
      if (noteByPort.size >= limit * 2) break;
    }
  }

  return Array.from(noteByPort.keys())
    .sort((a, b) => a - b)
    .slice(0, limit)
    .map((port) => {
      const note = noteByPort.get(port) ?? '';
      return {
        value: String(port),
        label: String(port),
        description: note || `${opts.proto.toUpperCase()} 空闲`,
      };
    });
}
