/**
 * 节点公网 IP 校验、Cloudflare 边缘段识别与 GeoIP 归属地查询（不写节点、可注入 mock fetch）。
 */
import { timed } from './timing';

const POS_TTL_MS = 24 * 3_600 * 1000;
const NEG_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;

interface CacheEntry {
  location: string | null;
  provider: string | null;
  expiresAt: number;
}

export interface GeoIpLookupResult {
  location: string | null;
  provider: string | null;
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

const ISO_SPECIAL_REGION: Record<string, string> = {
  HK: '香港',
  MO: '澳门',
  SG: '新加坡',
};

const CITY_ZH_MAP: Record<string, string> = {
  tokyo: '东京',
  osaka: '大阪',
  seoul: '首尔',
  frankfurt: '法兰克福',
  'frankfurt am main': '法兰克福',
  'san jose': '圣何塞',
  'los angeles': '洛杉矶',
  seattle: '西雅图',
  ashburn: '阿什本',
  virginia: '弗吉尼亚',
  'new york': '纽约',
  dallas: '达拉斯',
  chicago: '芝加哥',
  miami: '迈阿密',
  'silicon valley': '硅谷',
  london: '伦敦',
  amsterdam: '阿姆斯特丹',
  paris: '巴黎',
  falkenstein: '法尔肯施泰因',
  nuremberg: '纽伦堡',
  helsinki: '赫尔辛基',
  sydney: '悉尼',
  melbourne: '墨尔本',
  toronto: '多伦多',
  taipei: '台北',
  bangkok: '曼谷',
  'kuala lumpur': '吉隆坡',
  mumbai: '孟买',
  jakarta: '雅加达',
  hangzhou: '杭州',
  shanghai: '上海',
  beijing: '北京',
  shenzhen: '深圳',
  guangzhou: '广州',
  wuhan: '武汉',
  chengdu: '成都',
  nanjing: '南京',
  qingdao: '青岛',
  chongqing: '重庆',
  zhejiang: '浙江',
  guangdong: '广东',
  hubei: '湖北',
  jiangsu: '江苏',
};

let regionDisplay: Intl.DisplayNames | null | undefined;

function regionNameZh(code: string): string {
  if (regionDisplay === undefined) {
    try {
      regionDisplay = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
    } catch {
      regionDisplay = null;
    }
  }
  if (!regionDisplay) return '';
  try {
    return regionDisplay.of(code) ?? '';
  } catch {
    return '';
  }
}

function mapPlaceZh(raw: unknown): string {
  const text = asTrimmed(raw);
  if (!text || text === '0' || text.toLowerCase() === 'unknown') return '';
  return CITY_ZH_MAP[text.toLowerCase()] ?? text;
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

/** 解析含 ISO country_code 的备用 GeoIP JSON（get.geojs.io / api.ip.sb），并转为简洁中文位置。 */
export function formatIsoGeoLocation(payload: Record<string, unknown>): string | null {
  const code = asTrimmed(payload.country_code).toUpperCase();
  const validIso = /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ';
  if (validIso && ISO_SPECIAL_REGION[code]) {
    return ISO_SPECIAL_REGION[code]!;
  }

  const rawCountry = asTrimmed(payload.country);
  const fallbackCountry = rawCountry && rawCountry.toLowerCase() !== 'unknown' ? rawCountry : '';
  if (!validIso && !fallbackCountry) return null;

  const zhCountry = (validIso ? regionNameZh(code) : '') || fallbackCountry;
  if (!zhCountry) return null;
  const zhRegion = mapPlaceZh(payload.region);
  const zhCity = mapPlaceZh(payload.city);
  return formatGeoLocation({ country: zhCountry, region: zhRegion, city: zhCity });
}

function writeGeoCache(ip: string, entry: CacheEntry): void {
  if (geoCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = geoCache.keys().next().value;
    if (oldest !== undefined) geoCache.delete(oldest);
  }
  geoCache.set(ip, entry);
}

function readPayloadText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 从 ipwho.is / get.geojs.io / api.ip.sb 的 ISP/组织字段识别常见云厂商简称。 */
export function detectCloudProvider(payload: Record<string, unknown>): string | null {
  if (payload.success === false) return null;
  const conn =
    payload.connection && typeof payload.connection === 'object' && !Array.isArray(payload.connection)
      ? (payload.connection as Record<string, unknown>)
      : null;
  const candidates = [
    conn ? readPayloadText(conn.org) : '',
    conn ? readPayloadText(conn.isp) : '',
    readPayloadText(payload.organization_name),
    readPayloadText(payload.organization),
    readPayloadText(payload.isp),
    readPayloadText(payload.org),
    readPayloadText(payload.asn_organization),
  ].filter(Boolean);
  if (candidates.length === 0) return null;
  const text = candidates.join(' | ');
  if (/aliyun|alibaba/i.test(text)) return '阿里云';
  if (/tencent/i.test(text)) return '腾讯云';
  if (/huawei/i.test(text)) return '华为云';
  if (/\bamazon\b|\baws\b/i.test(text)) return 'AWS';
  if (/\bgoogle\b|\bgcp\b/i.test(text)) return 'GCP';
  if (/\boracle\b/i.test(text)) return 'Oracle';
  if (/\bmicrosoft\b|\bazure\b/i.test(text)) return 'Azure';
  if (/\bhetzner\b/i.test(text)) return 'Hetzner';
  if (/\bdigitalocean\b/i.test(text)) return 'DigitalOcean';
  if (/\bvultr\b|\bchoopa\b|constant company/i.test(text)) return 'Vultr';
  if (/\blinode\b|\bakamai\b/i.test(text)) return 'Linode';
  if (/\bdmit\b/i.test(text)) return 'DMIT';
  if (/\bit7\b|bandwagon/i.test(text)) return '搬瓦工';
  if (/\bcloudflare\b/i.test(text)) return 'Cloudflare';
  return null;
}

interface GeoProvider {
  url: (ip: string) => string;
  parse: (payload: Record<string, unknown>) => GeoIpLookupResult | null;
}

const GEO_PROVIDERS: ReadonlyArray<GeoProvider> = [
  {
    url: (ip) => `https://ipwho.is/${encodeURIComponent(ip)}?lang=zh-CN`,
    parse: (payload) => {
      const location = formatGeoLocation(payload);
      if (!location) return null;
      return { location, provider: detectCloudProvider(payload) };
    },
  },
  {
    url: (ip) => `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`,
    parse: (payload) => {
      const location = formatIsoGeoLocation(payload);
      if (!location) return null;
      return { location, provider: detectCloudProvider(payload) };
    },
  },
  {
    url: (ip) => `https://api.ip.sb/geoip/${encodeURIComponent(ip)}`,
    parse: (payload) => {
      const location = formatIsoGeoLocation(payload);
      if (!location) return null;
      return { location, provider: detectCloudProvider(payload) };
    },
  },
];

async function queryGeoProvider(
  provider: GeoProvider,
  ip: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GeoIpLookupResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await timed(
      'ext',
      async () => {
        const response = await fetchImpl(provider.url(ip), {
          headers: { accept: 'application/json', 'user-agent': 'khc-server/1.0' },
          signal: controller.signal,
        });
        if (!response.ok) return null;
        const body = (await response.json()) as unknown;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
        return provider.parse(body as Record<string, unknown>);
      },
      () => 'geoip',
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 查询公网 IP 对应的中文主机位置与可选云厂商简称（带 24h 进程内缓存）。 */
export async function lookupIpGeo(
  rawIp: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 2500,
): Promise<GeoIpLookupResult> {
  const ip = isRoutablePublicIp(rawIp);
  if (!ip || isCloudflareEdgeIp(ip) || !fetchImpl) {
    return { location: null, provider: null };
  }

  const now = Date.now();
  const cached = geoCache.get(ip);
  if (cached && cached.expiresAt > now) {
    return { location: cached.location, provider: cached.provider };
  }

  const perTryMs = Math.max(500, Math.min(timeoutMs, 2000));
  for (const geoProvider of GEO_PROVIDERS) {
    const result = await queryGeoProvider(geoProvider, ip, fetchImpl, perTryMs);
    if (result?.location) {
      writeGeoCache(ip, {
        location: result.location,
        provider: result.provider,
        expiresAt: now + POS_TTL_MS,
      });
      return result;
    }
  }

  writeGeoCache(ip, { location: null, provider: null, expiresAt: now + NEG_TTL_MS });
  return { location: null, provider: null };
}

/**
 * 查询公网 IP 对应的中文主机位置；自动跳过私网、非法 IP 与 Cloudflare 边缘段。
 * 首选 ipwho.is，限流/异常时依次回退 geojs / ip.sb；缺省 `fetchImpl` 时直接返回 null。
 */
export async function lookupIpLocation(
  rawIp: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 2500,
): Promise<string | null> {
  const { location } = await lookupIpGeo(rawIp, fetchImpl, timeoutMs);
  return location;
}
