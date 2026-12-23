// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommandPalette, type CommandGroup } from '../ui';
import { jsonResponse as json, renderApp } from '../test/renderApp';

afterEach(() => {
  cleanup();
});

describe('CommandPalette (#255)', () => {
  it('节点超过 8 台时仍可搜到第 9/10 台及对应分区条目', async () => {
    const onSelect = vi.fn();
    const hubs = Array.from({ length: 10 }, (_, idx) => `node-${idx + 1}`);
    const groups: CommandGroup[] = [
      {
        title: '节点',
        limit: 8,
        items: hubs.map((name) => ({
          id: `hub:${name}`,
          label: name,
          scope: '概况',
        })),
      },
      {
        title: '节点分区',
        limit: 4,
        items: hubs.flatMap((name) => [
          {
            id: `nav:/hubs/${name}/sites`,
            label: `${name} · 应用`,
            scope: '节点分区',
            keywords: `${name} 站点 sites`,
          },
          {
            id: `nav:/hubs/${name}/wireguard`,
            label: `${name} · 网络`,
            scope: '节点分区',
            keywords: `${name} wireguard peer`,
          },
        ]),
      },
    ];

    render(
      <CommandPalette open groups={groups} onClose={() => undefined} onSelect={onSelect} />,
    );

    // 初始视图受 limit=8 限制，node-9 不会先显示
    expect(screen.queryByRole('button', { name: /node-9/ })).toBeNull();

    // 输入关键词后不截断，第 9/10 台及分区入口均可命中并回车选择
    const input = screen.getByRole('textbox');
    await userEvent.type(input, 'node-9');

    expect(screen.getByRole('button', { name: /node-9.*概况/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /node-9 · 应用/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /node-9 · 网络/ })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /node-9 · 应用/ }));
    expect(onSelect).toHaveBeenCalledWith('nav:/hubs/node-9/sites');
  });

  it('#262 AppShell ⌘K 可搜到第 9 个节点的「新建站点」并导航到 ?drawer=site:new', async () => {
    const now = Math.floor(Date.now() / 1000);
    const nodes = Array.from({ length: 10 }, (_, idx) => ({
      id: `n-${idx + 1}`,
      name: `vm-${String(idx + 1).padStart(2, '0')}`,
      endpoint: `https://vm${idx + 1}.example.dev`,
      tunnelEndpoint: null,
      liveEndpoint: null,
      domain: `vm${idx + 1}.example.dev`,
      accessMode: 'domain',
      tunnelId: null,
      allowInsecure: false,
      preferredRoute: 'direct',
      status: 'online',
      lastSeenAt: now,
      createdAt: idx + 1,
      updatedAt: idx + 1,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/me') return json({ user: { name: 'admin' } });
        if (url === '/api/v1/nodes') return json({ nodes });
        if (url === '/api/v1/certs/expiring') return json({ checkedAt: now, expiringCerts: [] });
        if (url.endsWith('/probe')) return json({ probedAt: now, node: { id: 'n-1', reachable: true, route: 'direct', via: 'fetch', error: null, lastSeenAt: now } });
        return json({});
      }),
    );

    const { router } = await renderApp('/');
    await userEvent.click(await screen.findByRole('button', { name: /搜索节点或动作/ }));
    const input = await screen.findByRole('textbox');
    await userEvent.type(input, 'vm-09');
    const createSiteBtn = await screen.findByRole('button', { name: /vm-09 · 添加站点/ });
    await userEvent.click(createSiteBtn);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/hubs/n-9/sites');
    });
    expect(router.state.location.search).toMatchObject({ drawer: 'site:new' });
  });
});
