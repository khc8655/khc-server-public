// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { preloadHrefIntent, useIntentPreload } from './intentPreload';
import { Link } from '../ui/primitives';

const preloadRouteMock = vi.fn(async () => undefined);
const navigateMock = vi.fn(async () => undefined);

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useRouter: () => ({
      navigate: navigateMock,
      preloadRoute: preloadRouteMock,
    }),
  };
});

function TestAnchor({ onTrigger }: { onTrigger: () => void }) {
  const intent = useIntentPreload(onTrigger, 65);
  return (
    <a href="/hubs/nd-1" {...intent}>
      node-1
    </a>
  );
}

describe('intentPreload 悬停/聚焦意图预热', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadRouteMock.mockClear();
    navigateMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('鼠标悬停 >= 65ms 触发一次预热；快速划过或立即按下取消不触发', () => {
    const trigger = vi.fn();
    render(<TestAnchor onTrigger={trigger} />);
    const link = screen.getByRole('link', { name: 'node-1' });

    // 1. 快速划过（30ms < 65ms）：不触发
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    vi.advanceTimersByTime(30);
    fireEvent.pointerLeave(link);
    vi.advanceTimersByTime(100);
    expect(trigger).not.toHaveBeenCalled();

    // 2. 悬停 >= 65ms：只触发一次；未离开前不重复触发
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    vi.advanceTimersByTime(65);
    expect(trigger).toHaveBeenCalledTimes(1);
    fireEvent.focus(link);
    vi.advanceTimersByTime(100);
    expect(trigger).toHaveBeenCalledTimes(1);
    fireEvent.pointerLeave(link);
    fireEvent.blur(link);

    // 3. 刚移入就 pointerDown（模拟直接点击）：立即取消定时器，不预热
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    vi.advanceTimersByTime(10);
    fireEvent.pointerDown(link);
    fireEvent.focus(link);
    vi.advanceTimersByTime(100);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('preloadHrefIntent 预加载路由 chunk 与只读数据，跳过离线/待接入节点，并为可达节点预取 /overview（#232 R1）', async () => {
    const qc = new QueryClient();
    const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockResolvedValue(undefined);
    qc.setQueryData(
      ['hubs'],
      [
        {
          id: 'nd-online',
          name: 'online',
          status: 'online',
          lastSeenAt: 1700000000,
          endpoint: 'https://online.example.com',
          tunnelEndpoint: null,
          liveEndpoint: null,
          domain: 'online.example.com',
          accessMode: 'domain',
          tunnelId: null,
          allowInsecure: false,
          preferredRoute: 'direct',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'nd-offline',
          name: 'offline',
          status: 'offline',
          lastSeenAt: 1700000000,
          endpoint: 'https://off.example.com',
          tunnelEndpoint: null,
          liveEndpoint: null,
          domain: 'off.example.com',
          accessMode: 'domain',
          tunnelId: null,
          allowInsecure: false,
          preferredRoute: 'direct',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'nd-pending',
          name: 'pending',
          status: 'unknown',
          lastSeenAt: null,
          endpoint: null,
          tunnelEndpoint: null,
          liveEndpoint: null,
          domain: null,
          accessMode: 'domain',
          tunnelId: null,
          allowInsecure: false,
          preferredRoute: 'direct',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    );

    const preloadRoute = vi.fn(async () => undefined);

    preloadHrefIntent('/hubs/nd-online#top', { preloadRoute, queryClient: qc });
    expect(preloadRoute).toHaveBeenCalledWith({ href: '/hubs/nd-online' });
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
    expect(prefetchSpy.mock.calls[0]?.[0].queryKey).toEqual(['hubs', 'nd-online', 'overview']);

    // #232 R1：首页探活可达节点恢复悬停预取 /overview（依靠 30s staleTime 自然去重，点击进工作区复用首帧）
    qc.setQueryData(['hub-probe'], {
      itemsById: { 'nd-online': { id: 'nd-online', reachable: true } },
      at: Date.now(),
    });
    preloadHrefIntent('/hubs/nd-online', { preloadRoute, queryClient: qc });
    expect(prefetchSpy).toHaveBeenCalledTimes(2);

    preloadHrefIntent('/hubs/nd-offline', { preloadRoute, queryClient: qc });
    preloadHrefIntent('/hubs/nd-pending', { preloadRoute, queryClient: qc });
    expect(preloadRoute).toHaveBeenCalledTimes(4);
    expect(prefetchSpy).toHaveBeenCalledTimes(2);

    preloadHrefIntent('/hubs/nd-online/sites', { preloadRoute, queryClient: qc });
    await vi.waitFor(() => expect(prefetchSpy).toHaveBeenCalledTimes(3));
    expect(prefetchSpy.mock.calls[2]?.[0].queryKey).toEqual(['hubs', 'nd-online', 'apps', 'caddy-site']);

    preloadHrefIntent('/hubs/nd-online/wireguard', { preloadRoute, queryClient: qc });
    await vi.waitFor(() => expect(prefetchSpy).toHaveBeenCalledTimes(4));
    expect(prefetchSpy.mock.calls[3]?.[0].queryKey).toEqual(['hubs', 'nd-online', 'apps', 'wireguard']);

    preloadHrefIntent('/settings?tab=certs', { preloadRoute, queryClient: qc });
    await vi.waitFor(() => expect(prefetchSpy).toHaveBeenCalledTimes(5));
    expect(prefetchSpy.mock.calls[4]?.[0].queryKey).toEqual(['certs']);
  });

  it('Link 在无 QueryClientProvider 环境下安全降级不报错，有上下文时悬停触发路由预加载', async () => {
    render(<Link to="/hubs/nd-online" label="在线节点" />);
    const bareLink = screen.getByRole('link', { name: '在线节点' });
    fireEvent.pointerEnter(bareLink, { pointerType: 'mouse' });
    vi.advanceTimersByTime(80);
    expect(preloadRouteMock).toHaveBeenCalledWith({ href: '/hubs/nd-online' });

    cleanup();
    preloadRouteMock.mockClear();

    const qc = new QueryClient();
    const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockResolvedValue(undefined);
    render(
      <QueryClientProvider client={qc}>
        <Link to="/settings?tab=keys" label="密钥" />
      </QueryClientProvider>,
    );
    fireEvent.pointerEnter(screen.getByRole('link', { name: '密钥' }), { pointerType: 'mouse' });
    vi.advanceTimersByTime(80);
    expect(preloadRouteMock).toHaveBeenCalledWith({ href: '/settings?tab=keys' });
    await vi.waitFor(() => expect(prefetchSpy).toHaveBeenCalledTimes(1));
    expect(prefetchSpy.mock.calls[0]?.[0].queryKey).toEqual(['sshKeys']);
  });
});
