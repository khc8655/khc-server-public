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
_PUBLIC_IP_ENDPOINTS = (
    "https://4.ipw.cn",
    "https://checkip.amazonaws.com",
    "https://api64.ipify.org",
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


def _default_public_ip_fetcher() -> Optional[str]:
    """依次尝试外部只读 IP 探测端点；全部失败返回 None。"""

    for url in _PUBLIC_IP_ENDPOINTS:
        req = urllib.request.Request(url, headers={"User-Agent": "khc-agent"})
        try:
            with urllib.request.urlopen(req, timeout=_PUBLIC_IP_PROBE_TIMEOUT) as resp:
                raw = resp.read(128).decode("utf-8", errors="ignore")
        except Exception:
            continue
        ip = is_routable_public_ip(raw)
        if ip is not None:
            return ip
    return None


def probe_public_ip(
    kernel: Any,
    *,
    force: bool = False,
    wait_timeout: Optional[float] = None,
) -> Optional[str]:
    """带 1 小时进程内缓存的本机公网出站 IP 探测；超时转后台续探，不阻塞 ``/state``。"""

    fetcher_attr = getattr(kernel, "public_ip_fetcher", _UNSET)
    if fetcher_attr is None:
        return None
    fetcher: Callable[[], Optional[str]] = (
        _default_public_ip_fetcher if fetcher_attr is _UNSET else fetcher_attr
    )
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
            "last_ok": False,
            "probed_at": None,
            "in_flight": False,
            "event": None,
        }
        try:
            setattr(kernel, "_public_ip_cache", state)
        except Exception:
            pass

    lock: threading.Lock = state["lock"]
    now = clock()
    event: Optional[threading.Event] = None
    with lock:
        probed_at = state["probed_at"]
        ttl = PUBLIC_IP_CACHE_TTL if state["last_ok"] else PUBLIC_IP_NEGATIVE_TTL
        effective_ttl = min(ttl, PUBLIC_IP_FORCE_MIN_INTERVAL) if force else ttl
        if probed_at is not None and 0.0 <= (now - probed_at) < effective_ttl:
            return state["value"]
        if state["in_flight"]:
            event = state["event"]
        else:
            event = threading.Event()
            state["in_flight"] = True
            state["event"] = event

            def _run_probe() -> None:
                detected: Optional[str] = None
                try:
                    raw = fetcher()
                    detected = is_routable_public_ip(raw) if isinstance(raw, str) else None
                except Exception:
                    detected = None
                finally:
                    done_at = clock()
                    with lock:
                        if detected is not None:
                            state["value"] = detected
                            state["last_ok"] = True
                        else:
                            state["last_ok"] = False
                        state["probed_at"] = done_at
                        state["in_flight"] = False
                        event.set()

            thread = threading.Thread(target=_run_probe, daemon=True, name="khc-public-ip")
            thread.start()

    timeout = PUBLIC_IP_WAIT_TIMEOUT if wait_timeout is None else wait_timeout
    if event is not None:
        event.wait(timeout=max(0.0, timeout))
    with lock:
        return state["value"]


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

    host = host_info(kernel.paths)
    public_ip = probe_public_ip(kernel, force=force)
    if public_ip:
        host["publicIp"] = public_ip

    return {
        "ok": True,
        "host": host,
        "adapters": kernel.adapter_state_entries(),
        "ports": kernel.ports.entries(),
        "ops": collect_ops(kernel.paths, force=force),
        "agent": agent_info(kernel),
        "tasks": tasks_summary(kernel),
    }


def build_snapshot(kernel: Any) -> dict[str, Any]:
    """由 Kernel 组装轻量 ``/snapshot`` 响应（10s 轮询专用）。

    只含主机指标 + CPU/内存/磁盘/负载；不收集适配器状态、端口、服务/进程
    （那些需要子进程或网络探测，走一次性 ``/state``）。
    """

    return {
        "ok": True,
        "ts": int(time.time()),
        "host": host_info(kernel.paths),
        "ops": collect_snapshot(kernel.paths),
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
