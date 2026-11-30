// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Table, type ColumnDef } from '../ui';
import { DomainListCell, EndpointText, domainListSummary, splitEndpoint } from './IdentityCells';

afterEach(cleanup);

describe('关键标识不做中段省略（render.md #8）', () => {
  it('拆出 IP:端口 整体，前后说明分开', () => {
    expect(splitEndpoint('Peer peer-a 10.9.0.2:8080 · 在线')).toEqual({
      before: 'Peer peer-a ',
      endpoint: '10.9.0.2:8080',
      after: ' · 在线',
    });
    expect(splitEndpoint('本机 127.0.0.1:3430 +1')?.endpoint).toBe('127.0.0.1:3430');
    expect(splitEndpoint('外部 [2001:db8::1]:443')?.endpoint).toBe('[2001:db8::1]:443');
    expect(splitEndpoint('/var/www/html')).toBeNull();
  });

  it('EndpointText 把端口地址放在不可截断的独立节点里', () => {
    const { container } = render(<EndpointText text="Peer peer-a 10.9.0.2:8080 · 在线" />);
    expect(container.querySelector('.ui-cell-endpoint-addr')?.textContent).toBe('10.9.0.2:8080');
    expect(container.querySelector('.ui-truncate-middle')).toBeNull();
  });

  it('证书域名：首个完整域名 +「+N」，title 带全部', () => {
    expect(domainListSummary(['*.example.dev', 'example.dev', 'a.example.dev'])).toEqual({
      first: '*.example.dev',
      extra: 2,
    });
    expect(domainListSummary([])).toEqual({ first: '—', extra: 0 });
    const { container } = render(
      <DomainListCell domains={['*.example.dev', 'very-long-subdomain.example.dev']} />,
    );
    expect(container.querySelector('.ui-cell-domains-first')?.textContent).toBe('*.example.dev');
    expect(container.querySelector('.ui-cell-domains-extra')?.textContent).toBe('+1');
    expect(container.querySelector('.ui-cell-domains')?.getAttribute('title')).toBe(
      '*.example.dev, very-long-subdomain.example.dev',
    );
  });

  it('Table mono 列可指定尾部省略（命令行等）', () => {
    type Row = { id: string; cmd: string };
    const columns: ColumnDef<Row>[] = [
      { key: 'cmd', type: 'mono', header: 'cmd', value: (row) => row.cmd, truncate: 'end' },
      { key: 'def', type: 'mono', header: 'def', value: (row) => row.cmd },
    ];
    const cmd = '/usr/bin/caddy run --config /etc/caddy/Caddyfile';
    const { container } = render(
      <Table
        rows={[{ id: '1', cmd }]}
        columns={columns}
        rowKey={(row) => row.id}
        objectLabel="进程"
        empty={{ icon: 'server', title: '空' }}
      />,
    );
    const cells = container.querySelectorAll('.ui-cell-mono');
    expect(cells[0]?.querySelector('.ui-truncate-end')).toBeTruthy();
    expect(cells[1]?.querySelector('.ui-truncate-middle')).toBeTruthy();
  });
});
