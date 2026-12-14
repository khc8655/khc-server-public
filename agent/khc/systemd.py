"""统一 systemd 状态视图（#229）：单次 ``systemctl list-units --all`` 覆盖全节点 unit，带短缓存。

设计目标：
- 把一次 ``/state`` 原本分散的 4+ 次 ``systemctl`` 合并为 1 次 ``list-units --all --plain --no-legend``，
  同时由 ``ops.collect_ops``、``ops.collect_snapshot`` 与适配器（caddy/wireguard/port-forward）共用；
- 2s 短 TTL 内紧邻的 ``/snapshot`` 或二次 ``/state`` 零子进程；任何写动作调用 ``invalidate()`` 立即失效；
- 兼容 Debian/Ubuntu/RHEL 各版本输出（容忍偶发的前导 ``●`` / ``*`` 状态符号）；
- 支持 ``paths.systemctl_user``（profile=user 自动追加 ``--user``，修复 B10）。
"""

from __future__ import annotations

import subprocess
import threading
import time
from typing import Any, Callable, Iterable, Mapping, Optional

DEFAULT_VIEW_TTL = 2.0
DEFAULT_FAILED_TTL = 10.0
SYSTEMCTL_TIMEOUT = 2.5
ACTIVE_STATES = frozenset({"active", "activating", "reloading"})


def parse_list_units_output(stdout: str) -> dict[str, tuple[str, str, str]]:
    """解析 ``systemctl list-units --all --plain --no-legend --no-pager`` 输出。

    返回 ``{unit_name: (load, active, sub)}``；跳过空行或残缺行，自动剥离前导 ``●``/``*``。
    """

    units: dict[str, tuple[str, str, str]] = {}
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split()
        if parts and parts[0] in ("●", "*", "×", "○"):
            parts = parts[1:]
        if len(parts) < 4:
            continue
        name, load, active, sub = parts[0], parts[1], parts[2], parts[3]
        if "." not in name:
            continue
        units[name] = (load, active, sub)
    return units


def parse_batch_show_output(stdout: str) -> dict[str, dict[str, str]]:
    """解析批量 ``systemctl show -p Id -p SubState ... u1 u2``（段落以空行分隔）。"""

    result: dict[str, dict[str, str]] = {}
    current: dict[str, str] = {}
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line:
            unit_id = current.get("Id")
            if unit_id:
                result[unit_id] = current
            current = {}
            continue
        key, sep, val = line.partition("=")
        if sep:
            current[key.strip()] = val.strip()
    unit_id = current.get("Id")
    if unit_id:
        result[unit_id] = current
    return result


class SystemdView:
    """线程安全、带短 TTL 缓存的 systemd 视图。"""

    def __init__(
        self,
        *,
        user_mode: bool = False,
        ttl: float = DEFAULT_VIEW_TTL,
        failed_ttl: float = DEFAULT_FAILED_TTL,
        clock: Callable[[], float] = time.monotonic,
        runner: Optional[Callable[[list[str], float], Optional[str]]] = None,
    ) -> None:
        self.user_mode = bool(user_mode)
        self.ttl = max(0.0, float(ttl))
        self.failed_ttl = max(0.0, float(failed_ttl))
        self._clock = clock
        self._runner = runner or self._default_run
        self._lock = threading.Lock()
        self._gen: int = 0
        self._cached_at: float = 0.0
        self._has_cache: bool = False
        self._units: Optional[dict[str, tuple[str, str, str]]] = None
        self._inflight: Optional[tuple[int, threading.Event, dict[str, Any]]] = None
        self._failed_at: float = 0.0
        self._has_failed_cache: bool = False
        self._failed_list: Optional[list[str]] = None

    @staticmethod
    def _default_run(argv: list[str], timeout: float) -> Optional[str]:
        try:
            proc = subprocess.run(
                argv,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if proc.returncode != 0 and not (proc.stdout or "").strip():
            return None
        return proc.stdout or ""

    def _prefix(self) -> list[str]:
        return ["systemctl", "--user"] if self.user_mode else ["systemctl"]

    def invalidate(self) -> None:
        with self._lock:
            self._gen += 1
            self._has_cache = False
            self._units = None
            self._cached_at = 0.0
            self._has_failed_cache = False
            self._failed_list = None
            self._failed_at = 0.0

    def snapshot(self, *, force: bool = False) -> Optional[dict[str, tuple[str, str, str]]]:
        now = float(self._clock())
        wait_event: Optional[threading.Event] = None
        wait_box: Optional[dict[str, Any]] = None
        is_owner = False
        start_gen = 0
        own_event: Optional[threading.Event] = None
        own_box: Optional[dict[str, Any]] = None

        with self._lock:
            if not force and self._has_cache and self.ttl > 0 and (now - self._cached_at) < self.ttl:
                return dict(self._units) if self._units is not None else None
            if not force and self._inflight is not None and self._inflight[0] == self._gen:
                wait_event = self._inflight[1]
                wait_box = self._inflight[2]
            else:
                start_gen = self._gen
                own_event = threading.Event()
                own_box = {"units": None}
                self._inflight = (start_gen, own_event, own_box)
                is_owner = True

        if not is_owner and wait_event is not None and wait_box is not None:
            wait_event.wait(timeout=SYSTEMCTL_TIMEOUT + 1.0)
            units = wait_box.get("units")
            return dict(units) if isinstance(units, dict) else None

        assert own_event is not None and own_box is not None
        parsed: Optional[dict[str, tuple[str, str, str]]] = None
        try:
            stdout = self._runner(
                [*self._prefix(), "list-units", "--all", "--plain", "--no-legend", "--no-pager"],
                SYSTEMCTL_TIMEOUT,
            )
            parsed = parse_list_units_output(stdout) if stdout is not None else None
            own_box["units"] = parsed
            captured_at = float(self._clock())
            with self._lock:
                # 仅在探测期间未发生 invalidate（generation 未变化）时回填缓存（#231/N3）
                if self._gen == start_gen:
                    self._has_cache = True
                    self._units = parsed
                    self._cached_at = captured_at
                    if parsed is not None:
                        self._has_failed_cache = True
                        self._failed_list = sorted(
                            name for name, (_load, active, _sub) in parsed.items() if active == "failed"
                        )
                        self._failed_at = captured_at
            return dict(parsed) if parsed is not None else None
        finally:
            with self._lock:
                if self._inflight is not None and self._inflight[1] is own_event:
                    self._inflight = None
            own_event.set()

    @staticmethod
    def _normalize_unit(name: str) -> str:
        text = str(name).strip()
        if text and "." not in text:
            return f"{text}.service"
        return text

    def unit_state(self, name: str, *, force: bool = False) -> Optional[str]:
        """返回 unit 的 ACTIVE 状态；systemd 不可用返回 None，未加载返回 ``inactive``。"""

        units = self.snapshot(force=force)
        if units is None:
            return None
        row = units.get(self._normalize_unit(name))
        if row is None:
            return "inactive"
        return row[1]

    def unit_active(self, name: str, *, force: bool = False) -> Optional[bool]:
        state = self.unit_state(name, force=force)
        if state is None:
            return None
        return state in ACTIVE_STATES

    def active_by_prefix(
        self,
        prefix: str,
        suffix: str = ".service",
        *,
        force: bool = False,
    ) -> Optional[list[str]]:
        """返回所有 ACTIVE=active 且名称匹配 ``prefix*suffix`` 的中间标识列表。"""

        units = self.snapshot(force=force)
        if units is None:
            return None
        matched: list[str] = []
        for unit_name, (_load, active, _sub) in units.items():
            if active != "active":
                continue
            if unit_name.startswith(prefix) and unit_name.endswith(suffix):
                matched.append(unit_name[len(prefix) : len(unit_name) - len(suffix)])
        return sorted(matched)

    def failed_units(self, limit: int = 50, *, force: bool = False) -> Optional[list[str]]:
        """返回失败单元列表：优先命中全量视图或 10s 失败缓存，未命中时仅跑轻量 ``--state=failed``（#234）。"""

        cap = max(0, int(limit))
        now = float(self._clock())
        with self._lock:
            if not force and self._has_cache and self.ttl > 0 and (now - self._cached_at) < self.ttl:
                if self._units is None:
                    return None
                failed = sorted(name for name, (_load, active, _sub) in self._units.items() if active == "failed")
                return failed[:cap]
            if (
                not force
                and self._has_failed_cache
                and self.failed_ttl > 0
                and (now - self._failed_at) < self.failed_ttl
            ):
                return None if self._failed_list is None else list(self._failed_list[:cap])
            start_gen = self._gen

        stdout = self._runner(
            [*self._prefix(), "list-units", "--state=failed", "--plain", "--no-legend", "--no-pager"],
            SYSTEMCTL_TIMEOUT,
        )
        if stdout is None:
            parsed_failed: Optional[list[str]] = None
        else:
            units: list[str] = []
            for raw_line in stdout.splitlines():
                parts = raw_line.strip().split()
                if parts and parts[0] in ("●", "*", "×", "○"):
                    parts = parts[1:]
                if parts:
                    units.append(parts[0])
            parsed_failed = sorted(set(units))
        captured_at = float(self._clock())
        with self._lock:
            if self._gen == start_gen:
                self._has_failed_cache = True
                self._failed_list = parsed_failed
                self._failed_at = captured_at
        return None if parsed_failed is None else list(parsed_failed[:cap])

    def batch_show(
        self,
        units: Iterable[str],
        props: Iterable[str] = ("Id", "SubState", "NRestarts", "Result"),
    ) -> dict[str, dict[str, str]]:
        names = [self._normalize_unit(u) for u in units if str(u).strip()]
        if not names:
            return {}
        argv = [*self._prefix(), "show"]
        prop_list = list(props)
        if "Id" not in prop_list:
            prop_list.insert(0, "Id")
        for prop in prop_list:
            argv.extend(["-p", prop])
        argv.extend(names)
        stdout = self._runner(argv, SYSTEMCTL_TIMEOUT)
        if stdout is None:
            return {}
        return parse_batch_show_output(stdout)


def format_systemd_section(
    view: SystemdView,
    service_names: Iterable[str] = ("khc-agent", "caddy"),
    *,
    force: bool = False,
    failed_limit: int = 50,
) -> Optional[dict[str, object]]:
    """从统一视图派生 ``ops.services`` 结构；视图不可用返回 None（调用方回退）。"""

    units = view.snapshot(force=force)
    if units is None:
        return None
    services = []
    for name in service_names:
        row = units.get(SystemdView._normalize_unit(name))
        services.append({"name": name, "state": row[1] if row is not None else "inactive"})
    for unit_key in sorted(units):
        if unit_key != "cloudflared.service" and not (
            unit_key.startswith("cloudflared@") and unit_key.endswith(".service")
        ):
            continue
        row = units.get(unit_key)
        if row is None or row[0] == "not-found":
            continue
        services.append({"name": unit_key[: -len(".service")], "state": row[1]})
    failed = sorted(name for name, (_load, active, _sub) in units.items() if active == "failed")
    return {"services": services, "failedUnits": failed[:failed_limit]}


__all__ = [
    "ACTIVE_STATES",
    "DEFAULT_VIEW_TTL",
    "SystemdView",
    "format_systemd_section",
    "parse_batch_show_output",
    "parse_list_units_output",
]
