"""``GET /state`` 的组装：主机信息 + 适配器状态 + 端口登记。

返回结构（冻结，docs/design-v3.md §2.2）：

    {"ok": true,
     "host": {"hostname", "os", "kernel", "uptime", "load", "disk", "mem"},
     "adapters": [{"name", "version", "appliedRev", "status"}],
     "ports": [{"proto", "port", "app"}]}
"""

from __future__ import annotations

import ipaddress
import os
import platform
import shutil
import threading
import time
import urllib.request
from typing import Any, Callable, Optional

from .app_manifests import manifest_capabilities
from .ops import collect_ops, collect_snapshot
from .util import LOG, Paths

PUBLIC_IP_CACHE_TTL = 3600.0
PUBLIC_IP_NEGATIVE_TTL = 120.0
PUBLIC_IP_FORCE_MIN_INTERVAL = 60.0
PUBLIC_IP_WAIT_TIMEOUT = 0.8
_PUBLIC_IP_PROBE_TIMEOUT = 1.5
_PUBLIC_IP_V4_ENDPOINTS = (
    "https://4.ipw.cn",
    "https://checkip.amazonaws.com",
    "https://api4.ipify.org",
)
_PUBLIC_IP_V6_ENDPOINTS = (
    "https://6.ipw.cn",
    "https://api6.ipify.org",
    "https://ipv6.icanhazip.com",
)
_UNSET = object()

_DISALLOWED_V4_NETS = (
    ipaddress.IPv4Network("0.0.0.0/8"),
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("100.64.0.0/10"),
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
    ipaddress.IPv4Network("224.0.0.0/4"),
    ipaddress.IPv4Network("240.0.0.0/4"),
)
_DISALLOWED_V6_NETS = (
    ipaddress.IPv6Network("::/128"),
    ipaddress.IPv6Network("::1/128"),
    ipaddress.IPv6Network("fc00::/7"),
    ipaddress.IPv6Network("fe80::/10"),
    ipaddress.IPv6Network("ff00::/8"),
)


def is_routable_public_ip(raw: Optional[str]) -> Optional[str]:
    """校验并返回规范化公网 IPv4/IPv6；拒绝回环、私网、CGNAT、链路本地与保留地址。"""

    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or len(text) > 64:
        return None
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return None
    if isinstance(addr, ipaddress.IPv4Address):
        if any(addr in net for net in _DISALLOWED_V4_NETS):
            return None
        return str(addr)
    if any(addr in net for net in _DISALLOWED_V6_NETS):
        return None
    return str(addr)


def _has_global_ipv6(proc_root: str = "/proc") -> bool:
    """检查 Linux 网卡是否有可路由公网 IPv6 地址（纯 IPv4 节点快速跳过外网 IPv6 探测）。"""

    inet6_path = os.path.join(proc_root, "net", "if_inet6")
    if not os.path.isfile(inet6_path):
        # Linux 内核 ipv6.disable=1 时 /proc 存在但无 if_inet6 -> 明确无 IPv6；
        # 非 Linux 平台（如 macOS 开发测试）无 /proc 目录 -> 回退 True 不阻断外部探测。
        return not os.path.isdir(proc_root)
    try:
        with open(inet6_path, "r", encoding="ascii", errors="replace") as handle:
            for line in handle:
                parts = line.strip().split()
                if not parts:
                    continue
                hex_addr = parts[0]
                if len(hex_addr) != 32:
                    continue
                try:
                    addr = ipaddress.IPv6Address(int(hex_addr, 16))
                except ValueError:
                    continue
                if is_routable_public_ip(str(addr)):
                    return True
    except OSError:
        return False
    return False


def _probe_endpoints(urls: tuple[str, ...], *, expect_version: int) -> Optional[str]:
    for url in urls:
        req = urllib.request.Request(url, headers={"User-Agent": "khc-agent"})
        try:
            with urllib.request.urlopen(req, timeout=_PUBLIC_IP_PROBE_TIMEOUT) as resp:
                raw = resp.read(128).decode("utf-8", errors="ignore")
        except Exception:
            continue
        ip = is_routable_public_ip(raw)
        if ip is None:
            continue
        version = 6 if ":" in ip else 4
        if version == expect_version:
            return ip
    return None


def _default_public_ip_fetcher() -> Optional[str]:
    """依次尝试外部只读 IPv4 探测端点；全部失败返回 None。"""

    return _probe_endpoints(_PUBLIC_IP_V4_ENDPOINTS, expect_version=4)


def _has_ipv4_default_route(proc_route: str = "/proc/net/route") -> bool:
    """检查 Linux 是否有 IPv4 默认路由（Destination=00000000），用于双栈冷启动判定（#231/N9）。"""

    try:
        with open(proc_route, "r", encoding="ascii", errors="replace") as handle:
            next(handle, None)  # skip header
            for line in handle:
                parts = line.split()
                if len(parts) >= 4 and parts[1] == "00000000":
                    return True
    except OSError:
        return False
    return False


def _default_public_ipv6_fetcher() -> Optional[str]:
    """当主机具备公网 IPv6 地址时尝试外部只读 IPv6 探测端点；失败返回 None。"""

    if not _has_global_ipv6():
        return None
    return _probe_endpoints(_PUBLIC_IP_V6_ENDPOINTS, expect_version=6)


def probe_public_ips(
    kernel: Any,
    *,
    force: bool = False,
    wait_timeout: Optional[float] = None,
    swr: bool = False,
) -> tuple[Optional[str], Optional[str]]:
    """带 1 小时进程内缓存的双栈公网 IP 探测（primary, ipv6）；支持 SWR 后台刷新（#231/#234）。"""

    fetcher_attr = getattr(kernel, "public_ip_fetcher", _UNSET)
    fetcher6_attr = getattr(kernel, "public_ipv6_fetcher", _UNSET)
    if fetcher_attr is None and fetcher6_attr in (_UNSET, None):
        return None, None

    clock: Callable[[], float] = (
        getattr(kernel, "clock", None) or getattr(kernel, "_clock", None) or time.monotonic
    )
    if not callable(clock):
        clock = time.monotonic

    state = getattr(kernel, "_public_ip_cache", None)
    if state is None:
        state = {
            "lock": threading.Lock(),
            "value": None,
            "ipv6": None,
            "last_ok": False,
            "probed_at": None,
            "in_flight": False,
            "event": None,
        }
        try:
            setattr(kernel, "_public_ip_cache", state)
        except Exception:
            pass
    else:
        state.setdefault("ipv6", None)

    lock: threading.Lock = state["lock"]
    now = clock()
    event: Optional[threading.Event] = None
    with lock:
        probed_at = state["probed_at"]
        ttl = PUBLIC_IP_CACHE_TTL if state["last_ok"] else PUBLIC_IP_NEGATIVE_TTL
        effective_ttl = min(ttl, PUBLIC_IP_FORCE_MIN_INTERVAL) if force else ttl
        if probed_at is not None and 0.0 <= (now - probed_at) < effective_ttl:
            return state["value"], state["ipv6"]
        if state["in_flight"]:
            event = state["event"]
        else:
            event = threading.Event()
            state["in_flight"] = True
            state["event"] = event

            def _fetch_pair() -> tuple[Optional[str], Optional[str]]:
                has_v4 = fetcher_attr not in (_UNSET, None)
                has_v6 = fetcher6_attr not in (_UNSET, None)
                if has_v4 and not has_v6:
                    raw = fetcher_attr()
                    clean = is_routable_public_ip(raw) if isinstance(raw, str) else None
                    if clean and ":" in clean:
                        return clean, clean
                    return clean, None
                if has_v6 and fetcher_attr is None:
                    raw6 = fetcher6_attr()
                    clean6 = is_routable_public_ip(raw6) if isinstance(raw6, str) else None
                    clean6 = clean6 if clean6 and ":" in clean6 else None
                    return None, clean6

                fn4 = _default_public_ip_fetcher if fetcher_attr is _UNSET else fetcher_attr
                fn6 = _default_public_ipv6_fetcher if fetcher6_attr is _UNSET else fetcher6_attr
                res: dict[str, Optional[str]] = {"v4": None, "v6": None}

                def _get4() -> None:
                    try:
                        raw = fn4() if callable(fn4) else None
                        clean = is_routable_public_ip(raw) if isinstance(raw, str) else None
                        res["v4"] = clean
                    except Exception:
                        res["v4"] = None

                def _get6() -> None:
                    try:
                        raw = fn6() if callable(fn6) else None
                        clean = is_routable_public_ip(raw) if isinstance(raw, str) else None
                        res["v6"] = clean if clean and ":" in clean else None
                    except Exception:
                        res["v6"] = None

                t4 = threading.Thread(target=_get4, daemon=True)
                t6 = threading.Thread(target=_get6, daemon=True)
                t4.start()
                t6.start()
                t4.join()
                t6.join()
                v4 = res["v4"]
                v6 = res["v6"]
                if v4 and ":" in v4:
                    # 兼容显式注入了返回 IPv6 的单值 fetcher
                    return None, v6 or v4
                return v4, v6

            def _run_probe() -> None:
                detected_v4: Optional[str] = None
                detected_v6: Optional[str] = None
                try:
                    detected_v4, detected_v6 = _fetch_pair()
                except Exception:
                    detected_v4, detected_v6 = None, None
                finally:
                    done_at = clock()
                    with lock:
                        prev_value = state["value"]
                        prev_ipv6 = state["ipv6"]
                        prev_is_v4 = isinstance(prev_value, str) and "." in prev_value and ":" not in prev_value
                        if detected_v4 is not None:
                            state["value"] = detected_v4
                            # #231/N9：IPv6 偶发失败时保留旧 IPv6，不清空并缓存 1h
                            state["ipv6"] = detected_v6 if detected_v6 is not None else prev_ipv6
                            state["last_ok"] = True
                        elif detected_v6 is not None:
                            # #229/#231 N9：双栈主机 IPv4 探测偶发失败时保留已有 IPv4 主值；
                            # 冷启动若存在 IPv4 默认路由且配置了 v4 探测，同样走短退避重试 IPv4 而非缓存 1h。
                            state["ipv6"] = detected_v6
                            v4_expected = (fetcher_attr is _UNSET or callable(fetcher_attr)) and _has_ipv4_default_route()
                            if prev_is_v4:
                                state["last_ok"] = False
                            else:
                                state["value"] = detected_v6
                                state["last_ok"] = not v4_expected
                        else:
                            state["last_ok"] = False
                        state["probed_at"] = done_at
                        state["in_flight"] = False
                        event.set()

            thread = threading.Thread(target=_run_probe, daemon=True, name="khc-public-ip")
            thread.start()

    # #234：SWR 模式且已有缓存值时立刻返回旧值、后台静默刷新，消除 TTL 到期时的 0.8s 同步等待
    if swr and not force:
        with lock:
            if state["value"] is not None or state["ipv6"] is not None:
                return state["value"], state["ipv6"]

    timeout = PUBLIC_IP_WAIT_TIMEOUT if wait_timeout is None else wait_timeout
    if event is not None:
        event.wait(timeout=max(0.0, timeout))
    with lock:
        return state["value"], state["ipv6"]


def probe_public_ip(
    kernel: Any,
    *,
    force: bool = False,
    wait_timeout: Optional[float] = None,
) -> Optional[str]:
    """带 1 小时进程内缓存的本机公网出站 IP 探测；超时转后台续探，不阻塞 ``/state``。"""

    primary, _ = probe_public_ips(kernel, force=force, wait_timeout=wait_timeout)
    return primary


def _read_os_release() -> Optional[str]:
    try:
        with open("/etc/os-release", "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        return None
    return None


def _read_uptime() -> Optional[float]:
    try:
        with open("/proc/uptime", "r", encoding="ascii", errors="replace") as handle:
            return float(handle.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def _read_mem() -> Optional[dict[str, Any]]:
    """Linux /proc/meminfo；其他系统返回 None。"""

    values: dict[str, int] = {}
    try:
        with open("/proc/meminfo", "r", encoding="ascii", errors="replace") as handle:
            for line in handle:
                key, _, rest = line.partition(":")
                parts = rest.strip().split()
                if parts and parts[0].isdigit():
                    values[key.strip()] = int(parts[0]) * 1024
    except OSError:
        return None
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    if total is None:
        return None
    if available is None:
        available = values.get("MemFree")
    result: dict[str, Any] = {"total": total}
    if available is not None:
        result["available"] = available
        result["used"] = max(0, total - available)
        result["percent"] = round((total - available) / total * 100, 1) if total else 0.0
    return result


def _disk_usage(path: str) -> Optional[dict[str, Any]]:
    try:
        usage = shutil.disk_usage(path)
    except OSError:
        return None
    percent = round(usage.used / usage.total * 100, 1) if usage.total else 0.0
    return {"total": usage.total, "used": usage.used, "free": usage.free, "percent": percent}


def host_info(paths: Paths) -> dict[str, Any]:
    os_name = _read_os_release() or f"{platform.system()} {platform.release()}".strip()
    try:
        load: Optional[list[float]] = list(os.getloadavg())
    except (OSError, AttributeError):
        load = None
    disk_path = paths.data_dir if os.path.isdir(paths.data_dir) else paths.root
    return {
        "hostname": platform.node(),
        "os": os_name,
        "kernel": platform.release(),
        "uptime": _read_uptime(),
        "load": load,
        "disk": _disk_usage(disk_path),
        "mem": _read_mem(),
    }


def _adapter_mode(kernel: Any) -> Optional[str]:
    """从适配器的通用 state_summary 合并 mode；内核不引用具体应用名。"""

    for adapter in kernel.adapters():
        try:
            summary = adapter.state_summary(kernel.store.applied_config(adapter.name))
        except Exception:  # noqa: BLE001 - /state 不允许因单个应用汇总失败而炸
            continue
        if isinstance(summary, dict):
            mode = summary.get("mode")
            if mode in ("wg", "caddy"):
                return mode
    return None


def agent_info(kernel: Any) -> dict[str, Any]:
    """D7：Agent 自身上报。version/serverTime 必有；mode 仅在 WireGuard 已配置时出现；
    epoch（D-2/R-2 rev 纪元）仅在已从 apply 采纳时出现（新装/重装/待升级时缺省）。"""

    info: dict[str, Any] = {
        "version": str(getattr(kernel, "version", "0.1.0") or "0.1.0"),
        "serverTime": int(time.time()),
    }
    mode = _adapter_mode(kernel)
    if mode is not None:
        info["mode"] = mode
    epoch = getattr(kernel, "store", None)
    epoch = epoch.epoch() if epoch is not None and callable(getattr(epoch, "epoch", None)) else None
    if epoch:
        info["epoch"] = epoch
    info["capabilities"] = {"appManifest": manifest_capabilities()}
    return info


def tasks_summary(kernel: Any) -> dict[str, Any]:
    """B3：任务摘要（可选字段）；老内核/任务管理器异常时降级为空列表。"""

    manager = getattr(kernel, "tasks", None)
    snapshot = getattr(manager, "snapshot", None)
    if not callable(snapshot):
        return {"items": [], "total": 0, "truncated": False}
    try:
        return snapshot()
    except Exception:  # noqa: BLE001 - 任务摘要失败不能拖垮 /state
        LOG.warning("任务摘要生成失败", exc_info=True)
        return {"items": [], "total": 0, "truncated": False}


def build_state(kernel: Any, *, force: bool = False) -> dict[str, Any]:
    """由 Kernel 组装 /state 响应。

    ``force=True`` 跳过 ops 的 5 秒进程内缓存（``CACHE_TTL``）。写操作成功后前端
    会立刻重拉 /state 想把失败计数刷新，若落到缓存窗口里就会读到旧值 ——
    表现为「重启成功了，计数还是旧的」。
    """

    systemd_view = getattr(kernel, "systemd_view", None)
    if systemd_view is not None and callable(getattr(systemd_view, "snapshot", None)):
        # 并发启动适配器状态线程前预热一次统一 systemd 视图，防止多线程同时 miss 惊群（#229）
        try:
            systemd_view.snapshot(force=force)
        except Exception:  # noqa: BLE001
            pass

    # #234：host_info / 公网 IP / collect_ops 与适配器状态探测并行执行，降低 /state 串行尾延迟
    side: dict[str, Any] = {}

    def _collect_host_and_ops() -> None:
        host_val = host_info(kernel.paths)
        public_ip, public_ipv6 = probe_public_ips(kernel, force=force, swr=not force)
        if public_ip:
            host_val["publicIp"] = public_ip
        if public_ipv6:
            host_val["publicIpv6"] = public_ipv6
        side["host"] = host_val
        side["ops"] = collect_ops(kernel.paths, force=force, systemd_view=systemd_view)

    side_thread = threading.Thread(target=_collect_host_and_ops, daemon=True, name="khc-state-host-ops")
    side_thread.start()
    adapters = kernel.adapter_state_entries(force=force)
    side_thread.join()

    host = side.get("host") or host_info(kernel.paths)
    ops_payload = side.get("ops") or collect_ops(kernel.paths, force=force, systemd_view=systemd_view)

    return {
        "ok": True,
        "host": host,
        "adapters": adapters,
        "ports": kernel.ports.entries(),
        "ops": ops_payload,
        "agent": agent_info(kernel),
        "tasks": tasks_summary(kernel),
    }


def build_snapshot(kernel: Any) -> dict[str, Any]:
    """由 Kernel 组装轻量 ``/snapshot`` 响应（10s 轮询专用）。

    只含主机指标 + CPU/内存/磁盘/负载；不收集适配器状态、端口、服务/进程
    （那些需要子进程或网络探测，走一次性 ``/state``）。
    """

    systemd_view = getattr(kernel, "systemd_view", None)
    return {
        "ok": True,
        "ts": int(time.time()),
        "host": host_info(kernel.paths),
        "ops": collect_snapshot(kernel.paths, systemd_view=systemd_view),
        "agent": agent_info(kernel),
        "tasks": tasks_summary(kernel),
    }


__all__ = [
    "agent_info",
    "build_snapshot",
    "build_state",
    "host_info",
    "is_routable_public_ip",
    "probe_public_ip",
    "tasks_summary",
]
