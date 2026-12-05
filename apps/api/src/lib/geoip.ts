/**
 * 节点公网 IP 校验、Cloudflare 边缘段识别与 GeoIP 归属地查询（不写节点、可注入 mock fetch）。
 */

const POS_TTL_MS = 24 * 3_600 * 1000;
const NEG_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;

interface CacheEntry {
  location: string | null;
  expiresAt: number;
}

const geoCache = new Map<string, CacheEntry>();

export function resetGeoIpCacheForTests(): void {
  geoCache.clear();
}

function parseIpv4Uint32(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!) >>> 0;
}

function cidrV4(baseIp: string, maskBits: number): readonly [number, number] {
  const val = parseIpv4Uint32(baseIp);
  if (val === null) throw new Error(`Invalid CIDR base: ${baseIp}`);
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return [(val & mask) >>> 0, mask] as const;
}

function inCidrV4List(val: number, list: ReadonlyArray<readonly [number, number]>): boolean {
  return list.some(([net, mask]) => ((val & mask) >>> 0) === net);
}

const DISALLOWED_V4: ReadonlyArray<readonly [number, number]> = [
  cidrV4('0.0.0.0', 8),
  cidrV4('10.0.0.0', 8),
  cidrV4('100.64.0.0', 10),
  cidrV4('127.0.0.0', 8),
  cidrV4('169.254.0.0', 16),
  cidrV4('172.16.0.0', 12),
  cidrV4('192.168.0.0', 16),
  cidrV4('224.0.0.0', 4),
  cidrV4('240.0.0.0', 4),
];

const CLOUDFLARE_V4: ReadonlyArray<readonly [number, number]> = [
  cidrV4('103.21.244.0', 22),
  cidrV4('103.22.200.0', 22),
  cidrV4('103.31.4.0', 22),
  cidrV4('104.16.0.0', 12),
  cidrV4('108.162.192.0', 18),
  cidrV4('131.0.72.0', 22),
  cidrV4('141.101.64.0', 18),
  cidrV4('162.158.0.0', 15),
  cidrV4('172.64.0.0', 13),
  cidrV4('173.245.48.0', 20),
  cidrV4('188.114.96.0', 20),
  cidrV4('190.93.240.0', 20),
  cidrV4('197.234.240.0', 22),
  cidrV4('198.41.128.0', 17),
];

/** 解析 IPv6 文本为 8 个 16-bit hextet；不合法返回 null。 */
function parseIpv6Hextets(raw: string): number[] | null {
  if (!raw.includes(':')) return null;
  let text = raw.toLowerCase();
  const zoneIdx = text.indexOf('%');
  if (zoneIdx !== -1) return null;

  // 处理尾部 IPv4 内嵌（如 ::ffff:1.2.3.4）
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Uint32(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = text.split('::');
  if (dblParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const groups = parsePart(dblParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parsePart(dblParts[0]!);
  const tailGroups = parsePart(dblParts[1]!);
  if (!head || !tailGroups) return null;
  const missing = 8 - head.length - tailGroups.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tailGroups];
}

function mappedIpv4FromHextets(hextets: readonly number[]): string | null {
  const isV4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (!isV4Mapped) return null;
  const hi = hextets[6]!;
  const lo = hextets[7]!;
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** 校验并规范化可路由公网 IPv4 / IPv6 地址；不合法或属于私网/保留段返回 null。 */
export function isRoutablePublicIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/^\[|\]$/g, '');
  if (!text || text.length > 64) return null;

  const v4 = parseIpv4Uint32(text);
  if (v4 !== null) {
    if (inCidrV4List(v4, DISALLOWED_V4)) return null;
    return `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`;
  }

  const v6 = parseIpv6Hextets(text);
  if (!v6) return null;
  const mappedV4 = mappedIpv4FromHextets(v6);
  if (mappedV4) return isRoutablePublicIp(mappedV4);

  const allZero = v6.every((h) => h === 0);
  if (allZero) return null;
  const isLoopback = v6.slice(0, 7).every((h) => h === 0) && v6[7] === 1;
  if (isLoopback) return null;
  const first = v6[0]!;
  if ((first & 0xfe00) === 0xfc00) return null; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return null; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return null; // ff00::/8 multicast
  return text.toLowerCase();
}

/** 判断 IP 是否属于常见 Cloudflare Anycast 边缘 IP（代理流量出口，不代表源站真实归属地）。 */
export function isCloudflareEdgeIp(ip: string): boolean {
  const clean = isRoutablePublicIp(ip);
  if (!clean) return false;
  const v4 = parseIpv4Uint32(clean);
  if (v4 !== null) return inCidrV4List(v4, CLOUDFLARE_V4);
  const v6 = parseIpv6Hextets(clean);
  if (!v6) return false;
  // 2400:cb00::/32、2606:4700::/32、2803:f800::/32、2405:b500::/32、2405:8100::/32、2a06:98c0::/29、2c0f:f248::/32
  const hi = ((v6[0]! << 16) | v6[1]!) >>> 0;
  return (
    hi === 0x2400cb00 ||
    hi === 0x26064700 ||
    hi === 0x2803f800 ||
    hi === 0x2405b500 ||
    hi === 0x24058100 ||
    hi === 0x2c0ff248 ||
    (v6[0] === 0x2a06 && (v6[1]! & 0xfff8) === 0x98c0)
  );
}

function asTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 从 ipwho.is 响应拼出简洁中文位置（≤64 字符）。 */
export function formatGeoLocation(payload: Record<string, unknown>): string | null {
  if (payload.success === false) return null;
  const country = asTrimmed(payload.country);
  const region = asTrimmed(payload.region);
  const city = asTrimmed(payload.city);

  let text = '';
  if (city === '香港' || region === '香港' || city === '澳门' || region === '澳门') {
    text = city || region;
  } else if (country && city) {
    text = city === country || city.startsWith(country) ? city : `${country} · ${city}`;
  } else if (country && region) {
    text = region === country || region.startsWith(country) ? region : `${country} · ${region}`;
  } else {
    text = country || region || city;
  }

  const trimmed = text.trim();
  if (!trimmed) return null;
  return [...trimmed].slice(0, 64).join('');
}

function writeGeoCache(ip: string, entry: CacheEntry): void {
  if (geoCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = geoCache.keys().next().value;
    if (oldest !== undefined) geoCache.delete(oldest);
  }
  geoCache.set(ip, entry);
}

/**
 * 查询公网 IP 对应的中文主机位置；自动跳过私网、非法 IP 与 Cloudflare 边缘段。
 * 缺省 `fetchImpl` 时（单测默认未注入）直接返回 null，不产生外网请求。
 */
export async function lookupIpLocation(
  rawIp: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 2500,
): Promise<string | null> {
  const ip = isRoutablePublicIp(rawIp);
  if (!ip || isCloudflareEdgeIp(ip) || !fetchImpl) return null;

  const now = Date.now();
  const cached = geoCache.get(ip);
  if (cached && cached.expiresAt > now) {
    return cached.location;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`https://ipwho.is/${encodeURIComponent(ip)}?lang=zh-CN`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      writeGeoCache(ip, { location: null, expiresAt: now + NEG_TTL_MS });
      return null;
    }
    const body = (await response.json()) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      writeGeoCache(ip, { location: null, expiresAt: now + NEG_TTL_MS });
      return null;
    }
    const location = formatGeoLocation(body as Record<string, unknown>);
    writeGeoCache(ip, {
      location,
      expiresAt: now + (location ? POS_TTL_MS : NEG_TTL_MS),
    });
    return location;
  } catch {
    writeGeoCache(ip, { location: null, expiresAt: now + NEG_TTL_MS });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
