import { describe, expect, it } from 'vitest';
import {
  controlProbeRetryDelayMs,
  deriveHubChannels,
  shouldRetryControlProbe,
} from './channels';

const liveSnapshot = { ts: 123 };

describe('Hub 单控制面通道状态派生', () => {
  it('控制面可达时，节点可管理；快照只读不改变可写能力', () => {
    const channels = deriveHubChannels({
      controlReachable: true,
      live: { status: 'fallback', snapshot: null, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('managed-online');
    expect(channels.canApply).toBe(true);
    expect(channels.canMutate).toBe(true);
    expect(channels.canSave).toBe(true);
    expect(channels.readSource).toBe('forward');
  });

  it('控制面不可达且列表非在线时判定离线，保存配置仍允许（纯 D1 写）', () => {
    const channels = deriveHubChannels({
      controlReachable: false,
      controlError: 'Hub 不可达',
      live: { status: 'live', snapshot: liveSnapshot, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('offline');
    expect(channels.canApply).toBe(false);
    expect(channels.canMutate).toBe(false);
    expect(channels.canSave).toBe(true);
    expect(channels.readSource).toBe('forward');
    expect(channels.live.lastFrameAt).toBe(123);
  });

  it('两边都不可达时离线，保存配置仍允许（纯 D1 写）', () => {
    const channels = deriveHubChannels({
      controlReachable: false,
      live: { status: 'fallback', snapshot: null, error: 'timeout', mode: 'forward' },
    });
    expect(channels.presence).toBe('offline');
    expect(channels.canApply).toBe(false);
    expect(channels.canSave).toBe(true);
    expect(channels.readSource).toBe('forward');
  });

  it('S-03：从未上线且非鉴权错误 → not-installed；有上线记录或鉴权失败仍为 offline', () => {
    const live = { status: 'fallback' as const, snapshot: null, error: null, mode: 'forward' as const };
    const fresh = deriveHubChannels({ controlReachable: false, controlError: 'Hub 不可达', live, lastSeenAt: null });
    expect(fresh.presence).toBe('not-installed');
    expect(fresh.canApply).toBe(false);
    expect(fresh.canSave).toBe(true);
    expect(deriveHubChannels({ controlReachable: false, live, lastSeenAt: 1_700_000_000 }).presence).toBe('offline');
    expect(
      deriveHubChannels({ controlReachable: false, controlError: '鉴权失败', live, lastSeenAt: null }).presence,
    ).toBe('offline');
    // lastSeenAt 未知时不推断
    expect(deriveHubChannels({ controlReachable: false, live }).presence).toBe('offline');
  });

  it('探测中保持 unknown，不提前宣称在线', () => {
    const channels = deriveHubChannels({
      controlReachable: null,
      live: { status: 'disabled', snapshot: null, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('unknown');
    expect(channels.canApply).toBe(false);
    expect(channels.canSave).toBe(true);
  });

  it('达到自动刷新上限后保留已有快照帧与 stopped 状态', () => {
    const channels = deriveHubChannels({
      controlReachable: true,
      live: { status: 'stopped', snapshot: liveSnapshot, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('managed-online');
    expect(channels.live.status).toBe('stopped');
  });

  it('探测失败但节点列表仍在线时保持 unknown，不误报离线', () => {
    const channels = deriveHubChannels({
      controlReachable: false,
      controlError: 'timeout',
      knownStatus: 'online',
      live: { status: 'disabled', snapshot: null, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('unknown');
    expect(channels.canApply).toBe(false);
  });

  it('探测失败且节点列表离线时判定离线', () => {
    const channels = deriveHubChannels({
      controlReachable: false,
      knownStatus: 'offline',
      live: { status: 'disabled', snapshot: null, error: null, mode: 'forward' },
    });
    expect(channels.presence).toBe('offline');
  });
});

describe('控制面补探（D-03 + 弱网自愈）', () => {
  it('探测失败但快照有新帧时 0ms 立即补探（最多 3 次）', () => {
    const base = { controlReachable: false, hasLiveFrame: true, fetching: false, lastSeenAt: 1_700_000_000 };
    expect(controlProbeRetryDelayMs({ ...base, attempts: 0 })).toBe(0);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 2 })).toBe(0);
    // 第 4 次起不再 0ms 狂刷，改为退避阶梯等待
    expect(controlProbeRetryDelayMs({ ...base, attempts: 3 })).toBe(60_000);
  });

  it('非指标页（无快照 hasLiveFrame=false）离线时也按 5s→15s→30s→60s 自动复核，彻底解除死锁', () => {
    const base = {
      controlReachable: false,
      controlError: 'Hub 不可达',
      hasLiveFrame: false,
      fetching: false,
      lastSeenAt: 1_700_000_000,
    };
    expect(controlProbeRetryDelayMs({ ...base, attempts: 0 })).toBe(5_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 1 })).toBe(15_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 2 })).toBe(30_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 3 })).toBe(60_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 19 })).toBe(60_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 20 })).toBeNull();
  });

  it('正在请求、已可达或鉴权失败时不补探；未上线新节点最多尝试 3 次', () => {
    expect(
      shouldRetryControlProbe({
        attempts: 0,
        controlReachable: false,
        hasLiveFrame: true,
        fetching: true,
      }),
    ).toBe(false);
    expect(
      shouldRetryControlProbe({
        attempts: 0,
        controlReachable: true,
        hasLiveFrame: true,
        fetching: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryControlProbe({
        attempts: 0,
        controlReachable: false,
        controlError: 'Agent 鉴权失败（HTTP 401）',
        hasLiveFrame: false,
        fetching: false,
      }),
    ).toBe(false);
    expect(
      controlProbeRetryDelayMs({
        attempts: 2,
        controlReachable: false,
        hasLiveFrame: false,
        fetching: false,
        lastSeenAt: null,
      }),
    ).toBe(30_000);
    expect(
      controlProbeRetryDelayMs({
        attempts: 3,
        controlReachable: false,
        hasLiveFrame: false,
        fetching: false,
        lastSeenAt: null,
      }),
    ).toBeNull();
  });

  it('请求本身失败（无 reachable 数据）时按 1.5s 起步退避补探', () => {
    const base = {
      controlReachable: null,
      hasLiveFrame: false,
      fetching: false,
      failed: true,
    };
    expect(controlProbeRetryDelayMs({ ...base, attempts: 0 })).toBe(1_500);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 1 })).toBe(15_000);
    expect(controlProbeRetryDelayMs({ ...base, attempts: 0, fetching: true })).toBeNull();
  });

  it('请求失败但有快照帧时同样补探；未失败且无数据时不补探', () => {
    expect(
      shouldRetryControlProbe({
        attempts: 0,
        controlReachable: null,
        hasLiveFrame: true,
        fetching: false,
        failed: true,
      }),
    ).toBe(true);
    expect(
      shouldRetryControlProbe({
        attempts: 0,
        controlReachable: null,
        hasLiveFrame: true,
        fetching: false,
        failed: false,
      }),
    ).toBe(false);
  });
});
