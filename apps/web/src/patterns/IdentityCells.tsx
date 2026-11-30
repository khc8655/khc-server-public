/**
 * 表格里的关键标识单元格（render.md #8）：中段省略会把 IP:端口、证书域名截得认不出，
 * 这里保证关键标识完整显示，只截断它周围的说明文字。
 */
import { Truncate } from '../ui';

/** `host:port` / `[v6]:port`：IP 与端口作为整体不截断。 */
const ENDPOINT_RE = /(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*):\d{1,5}\b/;

export interface EndpointParts {
  before: string;
  endpoint: string;
  after: string;
}

/** 拆出文本里第一个 `host:port`；没有则返回 null。 */
export function splitEndpoint(text: string): EndpointParts | null {
  const match = ENDPOINT_RE.exec(text);
  if (!match || match.index === undefined) return null;
  return {
    before: text.slice(0, match.index),
    endpoint: match[0],
    after: text.slice(match.index + match[0].length),
  };
}

/** 含 `IP:端口` 的说明文字：端口地址完整显示，前面的说明在空间不足时尾部省略。 */
export function EndpointText({ text }: { text: string }) {
  const parts = splitEndpoint(text);
  if (!parts) {
    return (
      <span className="ui-cell-mono mono">
        <Truncate text={text || '—'} />
      </span>
    );
  }
  return (
    <span className="ui-cell-mono mono ui-cell-endpoint" title={text}>
      {parts.before.trim() ? (
        <span className="ui-cell-endpoint-label">
          <Truncate text={parts.before.trimEnd()} />
        </span>
      ) : null}
      <span className="ui-cell-endpoint-addr">{parts.endpoint}</span>
      {parts.after ? <span className="ui-cell-endpoint-after">{parts.after}</span> : null}
    </span>
  );
}

export interface DomainListSummary {
  first: string;
  extra: number;
}

export function domainListSummary(domains: readonly string[]): DomainListSummary {
  const list = domains.map((domain) => domain.trim()).filter(Boolean);
  return { first: list[0] ?? '—', extra: Math.max(0, list.length - 1) };
}

/** 证书域名列：首个域名完整显示 +「+N」，全文放在 title 里。 */
export function DomainListCell({ domains }: { domains: readonly string[] }) {
  const { first, extra } = domainListSummary(domains);
  return (
    <span className="ui-cell-mono mono ui-cell-domains" title={domains.join(', ')}>
      <span className="ui-cell-domains-first">{first}</span>
      {extra > 0 ? <span className="ui-cell-domains-extra">+{extra}</span> : null}
    </span>
  );
}
