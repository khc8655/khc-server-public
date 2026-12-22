// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommandPalette, type CommandGroup } from '../ui';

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
});
