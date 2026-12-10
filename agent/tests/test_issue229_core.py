"""#229（审查-5）解冻 agent/khc 核心优化回归测试。"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest import mock

from khc import Adapter, Ctx, File
from khc.adapters import RunResult, default_command_runner, load_adapters
from khc.kernel import Kernel
from khc.state import build_snapshot, build_state, probe_public_ips
from khc.systemd import SystemdView, parse_batch_show_output, parse_list_units_output
from khc.util import Busy, Paths, atomic_write, ensure_dir, save_json

AGENT_DIR = Path(__file__).resolve().parent.parent
ADAPTERS_DIR = AGENT_DIR / "adapters"
sys.path.insert(0, str(AGENT_DIR))
from adapters.host_ops import khc_host  # noqa: E402


def _load_host_ops_cls():
    spec = importlib.util.spec_from_file_location("_test229_host_ops", ADAPTERS_DIR / "host_ops.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.HostOps


HostOps = _load_host_ops_cls()


class FakeProcResult:
    def __init__(self, args: list[str], rc: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.args = args
        self.returncode = rc
        self.stdout = stdout
        self.stderr = stderr


class CountingAdapter(Adapter):
    name = "counter"
    version = "1.0.0"
    api = 1
    ports: list[Any] = []
    actions = {
        "noop_write": {"mode": "sync", "write": True},
    }

    def __init__(self) -> None:
        super().__init__()
        self.status_calls = 0
        self.seq = 0

    def render(self, ctx: Ctx, config: Mapping[str, Any]) -> list[File]:
        return [File(os.path.join(ctx.data, "counter.txt"), str(config.get("v", "1")), mode=0o644)]

    def port_claims(self, config: Mapping[str, Any]) -> list[dict[str, Any]]:
        port = config.get("port")
        if isinstance(port, int) and port > 0:
            return [{"proto": "tcp", "port": port}]
        return []

    def status(self, ctx: Ctx) -> dict[str, Any]:
        self.status_calls += 1
        self.seq += 1
        return {"seq": self.seq}

    def action_noop_write(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        return {"ok": True}


class PortWatcherAdapter(Adapter):
    name = "watcher"
    version = "1.0.0"
    api = 1
    ports: list[Any] = []

    def __init__(self) -> None:
        super().__init__()
        self.notified = 0

    def render(self, ctx: Ctx, config: Mapping[str, Any]) -> list[File]:
        return []

    def on_ports_changed(self, ctx: Ctx) -> dict[str, Any]:
        self.notified += 1
        return {"synced": True}


class SlowHostAdapter(Adapter):
    name = "host-slow"
    version = "1.0.0"
    api = 1
    ports: list[Any] = []
    actions = {
        "swap": {"mode": "task", "write": True, "lock": "host"},
        "quick_host": {"mode": "sync", "write": True, "lock": "host"},
    }

    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()

    def render(self, ctx: Ctx, config: Mapping[str, Any]) -> list[File]:
        return []

    def action_swap(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        self.started.set()
        self.release.wait(timeout=5.0)
        return {"ok": True, "done": True}

    def action_quick_host(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        return {"ok": True}


class Issue229CoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-issue229-")
        self.root = self._tmp.name
        self.paths = Paths.from_env({"KHC_ROOT": self.root})
        self.paths.ensure_dirs()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_status_ttl_cache_hit_force_and_write_invalidation(self) -> None:
        now = {"t": 1_730_000_000.0}
        adapter = CountingAdapter()
        kernel = Kernel(
            self.paths,
            [adapter],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
            status_ttl=2.5,
            clock=lambda: now["t"],
        )
        kernel.public_ip_fetcher = None  # type: ignore[attr-defined]
        kernel.public_ipv6_fetcher = None  # type: ignore[attr-defined]

        # 1) 首次拉取执行 status()
        first = kernel.adapter_state_entries()
        self.assertEqual(first[0]["status"], {"seq": 1})
        self.assertEqual(adapter.status_calls, 1)

        # 2) TTL 内（+1.0s）命中短缓存，不调用 status()
        now["t"] += 1.0
        second = kernel.adapter_state_entries()
        self.assertEqual(second[0]["status"], {"seq": 1})
        self.assertEqual(adapter.status_calls, 1)

        # 3) force=True 强制穿透短缓存
        forced = kernel.adapter_state_entries(force=True)
        self.assertEqual(forced[0]["status"], {"seq": 2})
        self.assertEqual(adapter.status_calls, 2)

        # 4) 任何写动作立即失效短缓存，紧接的 /state 拿到最新值
        kernel.handle_action("counter", "noop_write", {"idempotencyKey": "k-inval-1"})
        after_write = kernel.adapter_state_entries()
        self.assertEqual(after_write[0]["status"], {"seq": 3})
        self.assertEqual(adapter.status_calls, 3)

        # 5) 超过 TTL（+3.0s）自然过期刷新
        now["t"] += 3.0
        expired = kernel.adapter_state_entries()
        self.assertEqual(expired[0]["status"], {"seq": 4})
        self.assertEqual(adapter.status_calls, 4)

    def test_notify_ports_changed_only_when_ports_actually_changed(self) -> None:
        counter = CountingAdapter()
        watcher = PortWatcherAdapter()
        kernel = Kernel(
            self.paths,
            [counter, watcher],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
        )

        # 1) 不涉及端口变更的自定义写动作：不触发 on_ports_changed
        kernel.handle_action("counter", "noop_write", {"idempotencyKey": "k-noop-1"})
        self.assertEqual(watcher.notified, 0)

        # 2) 首次 apply 登记 tcp/8080：端口变化 -> 触发 1 次
        kernel.handle_action(
            "counter",
            "apply",
            {"idempotencyKey": "k-apply-1", "expectRev": 1, "config": {"v": "1", "port": 8080}},
        )
        self.assertEqual(watcher.notified, 1)

        # 3) 再次 apply 改配置但不改端口：端口未变 -> 不触发
        kernel.handle_action(
            "counter",
            "apply",
            {"idempotencyKey": "k-apply-2", "expectRev": 2, "config": {"v": "2", "port": 8080}},
        )
        self.assertEqual(watcher.notified, 1)

        # 4) apply 改端口到 9090：端口变化 -> 触发第 2 次
        kernel.handle_action(
            "counter",
            "apply",
            {"idempotencyKey": "k-apply-3", "expectRev": 3, "config": {"v": "3", "port": 9090}},
        )
        self.assertEqual(watcher.notified, 2)

    def test_split_write_lock_domains_host_vs_net(self) -> None:
        slow_host = SlowHostAdapter()
        net_adapter = CountingAdapter()
        host_ops = HostOps()
        kernel = Kernel(
            self.paths,
            [slow_host, net_adapter, host_ops],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
        )
        try:
            # 启动长耗时 host 域任务（模拟 tune.swap 持锁）
            submitted = kernel.handle_action("host-slow", "swap", {"idempotencyKey": "k-swap-1"})
            self.assertTrue(submitted["ok"])
            self.assertTrue(slow_host.started.wait(timeout=2.0))

            # 1) 同属 host 域的写动作被 409 busy 拒绝
            with self.assertRaises(Busy) as host_busy:
                kernel.handle_action("host-slow", "quick_host", {"idempotencyKey": "k-host-2"})
            self.assertEqual(host_busy.exception.details.get("lockDomain"), "host")

            # 2) 属于 net 域的写动作（组网/站点发布/fw）不阻塞，直接成功
            net_res = kernel.handle_action(
                "counter",
                "apply",
                {"idempotencyKey": "k-net-1", "expectRev": 1, "config": {"v": "1", "port": 8443}},
            )
            self.assertTrue(net_res["ok"])

            # 3) 校验 HostOps 锁域分类：fw.* 归 net，tune.swap 归 host
            self.assertEqual(
                host_ops.lock_domain("call_task", {"params": {"verb": "fw.apply"}}, {}),
                "net",
            )
            self.assertEqual(
                host_ops.lock_domain("call_task", {"params": {"verb": "tune.swap"}}, {}),
                "host",
            )
            self.assertEqual(host_ops.lock_domain("install_nftables", {}, {}), "net")
        finally:
            slow_host.release.set()
            kernel.close()

    def test_systemd_view_parsing_and_steady_state_spawn_budget(self) -> None:
        # 1) 验证真实发行版格式（含前导 ● 符号与批量 show 输出）
        sample_units = (
            "  khc-agent.service           loaded active   running KHC Agent\n"
            "  caddy.service               loaded active   running Caddy\n"
            "  wg-quick@wg0.service        loaded active   exited  WireGuard via wg-quick\n"
            "  khc-forward-ssh1.service    loaded active   running Forward ssh1\n"
            "  khc-forward-ssh2.service    loaded active   running Forward ssh2\n"
            "● broken.service              loaded failed   failed  Broken unit\n"
        )
        parsed = parse_list_units_output(sample_units)
        self.assertEqual(parsed["khc-agent.service"], ("loaded", "active", "running"))
        self.assertEqual(parsed["broken.service"], ("loaded", "failed", "failed"))

        show_out = (
            "Id=khc-forward-ssh1.service\nSubState=running\nNRestarts=0\nResult=success\n\n"
            "Id=broken.service\nSubState=failed\nNRestarts=3\nResult=exit-code\n"
        )
        shown = parse_batch_show_output(show_out)
        self.assertEqual(shown["broken.service"]["NRestarts"], "3")

        # 2) 验证 user_mode 追加 --user（B10）
        seen_argv: list[list[str]] = []
        user_view = SystemdView(
            user_mode=True,
            runner=lambda argv, _t: (seen_argv.append(argv) or "") if False else (seen_argv.append(list(argv)), sample_units)[1],
        )
        self.assertTrue(user_view.unit_active("khc-agent"))
        self.assertEqual(seen_argv[0][:2], ["systemctl", "--user"])
        self.assertEqual(user_view.failed_units(), ["broken.service"])
        self.assertEqual(len(seen_argv), 1, "2s 缓存期内不重复调 systemctl")

        # 3) 端到端全适配器稳态 /state ≤ 2 子进程，/snapshot 在 2s 内 = 0 子进程
        wg_dir = os.path.join(self.paths.etc_dir, "wireguard")
        ensure_dir(wg_dir, 0o700)
        atomic_write(os.path.join(wg_dir, "wg0.conf"), "[Interface]\nListenPort = 51820\n", mode=0o600)
        atomic_write(self.paths.caddyfile, f"import {self.paths.caddy_dir}/*.caddy\n", mode=0o644)
        atomic_write(
            os.path.join(self.paths.caddy_dir, "khc-sites.caddy"),
            "app.example.com {\n  reverse_proxy 127.0.0.1:8080\n}\n",
            mode=0o644,
        )
        save_json(
            self.paths.state_file,
            {
                "apps": {
                    "wireguard": {
                        "appliedRev": 1,
                        "config": {
                            "enabled": True,
                            "interface": {"name": "wg0", "listenPort": 51820},
                            "peers": [{"name": "p1", "publicKey": "A" * 43 + "=", "allowedIps": ["10.99.0.2/32"]}],
                        },
                    },
                    "port-forward": {
                        "appliedRev": 1,
                        "config": {
                            "forwards": [
                                {"name": "ssh1", "listenPort": 7001, "targetHost": "10.99.0.2", "targetPort": 22, "enabled": True},
                                {"name": "ssh2", "listenPort": 7002, "targetHost": "10.99.0.2", "targetPort": 22, "enabled": True},
                            ]
                        },
                    },
                    "caddy-site": {
                        "appliedRev": 1,
                        "config": {"sites": [{"name": "app", "domains": ["app.example.com"], "enabled": True}]},
                    },
                }
            },
            mode=0o600,
        )
        fake_bin = os.path.join(self.root, "bin")
        ensure_dir(fake_bin, 0o755)
        for name in ("wg", "socat", "caddy", "iptables"):
            atomic_write(os.path.join(fake_bin, name), "#!/bin/sh\nexit 0\n", mode=0o755)

        calls: list[list[str]] = []

        def fake_subprocess_run(cmd, *args, **kwargs):
            argv = [str(x) for x in cmd]
            calls.append(argv)
            if argv[:2] == ["caddy", "version"]:
                return FakeProcResult(argv, 0, "v2.8.4 h1:abc\n")
            if argv[:2] == ["caddy", "validate"]:
                return FakeProcResult(argv, 0, "Valid configuration\n")
            if argv[:2] == ["socat", "-V"]:
                return FakeProcResult(argv, 0, "socat version 1.7.4.4\n")
            if argv[:3] == ["wg", "show", "wg0"]:
                return FakeProcResult(argv, 0, "priv\tpub\t51820\toff\n")
            if argv[:3] == ["systemctl", "list-units", "--all"]:
                return FakeProcResult(argv, 0, sample_units)
            return FakeProcResult(argv, 0, "")

        which_map = {name: os.path.join(fake_bin, name) for name in ("wg", "socat", "caddy", "iptables")}
        adapters = load_adapters(str(ADAPTERS_DIR))
        kernel = Kernel(self.paths, adapters, command_runner=default_command_runner)
        kernel.public_ip_fetcher = lambda: "203.0.113.10"  # type: ignore[attr-defined]
        kernel.public_ipv6_fetcher = lambda: None  # type: ignore[attr-defined]
        try:
            with (
                mock.patch("subprocess.run", side_effect=fake_subprocess_run),
                mock.patch("shutil.which", side_effect=lambda n, *a, **kw: which_map.get(n)),
            ):
                # 冷启动预热
                build_state(kernel, force=True)
                calls.clear()

                # 稳态 /state（force=True 穿透 2.5s 状态缓存）应只起 <= 2 个子进程（list-units + wg dump）
                state = build_state(kernel, force=True)
                self.assertLessEqual(len(calls), 2, f"统一 SystemdView 后稳态 /state 子进程超 2: {calls}")
                self.assertEqual(state["ops"]["services"]["failedUnits"], ["broken.service"])

                # 紧接着的 /state（2.5s 内非 force）：命中内核状态短缓存 + ops 缓存，0 子进程！
                calls.clear()
                build_state(kernel, force=False)
                self.assertEqual(len(calls), 0, f"短缓存命中应 0 子进程: {calls}")

                # 紧接着的 /snapshot（2s 内）：复用 SystemdView，0 子进程！
                calls.clear()
                snap = build_snapshot(kernel)
                self.assertEqual(len(calls), 0, f"/snapshot 2s 内应复用 SystemdView 0 子进程: {calls}")
                self.assertEqual(snap["ops"]["failedUnits"], ["broken.service"])
        finally:
            kernel.close()

    def test_host_ops_self_read_verbs_inproc_zero_subprocess(self) -> None:
        adapter = HostOps()
        ctx = Ctx(self.paths, command_runner=default_command_runner)
        # 监控所有 subprocess.run：绝对不能派生 Python 解释器执行 khc-host（允许 version 内部探 nft）
        spawned: list[list[str]] = []

        def fake_subproc(cmd, *args, **kwargs):
            argv = [str(x) for x in cmd]
            spawned.append(argv)
            if argv and os.path.basename(argv[0]) == os.path.basename(sys.executable):
                raise AssertionError(f"本机只读动词不应派生 Python 解释器: {argv}")
            return FakeProcResult(argv, 0, "nftables v1.0.9\n")

        with mock.patch("subprocess.run", side_effect=fake_subproc):
            res = adapter.action_call(ctx, {"params": {"target": "self", "verb": "version", "params": {}}})
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["data"]["version"], khc_host.SCRIPT_VERSION)
        self.assertFalse(any("khc-host" in " ".join(c) for c in spawned), spawned)

        # 验证 run_inproc_read 拒绝写动词且线程隔离 state_dir
        rejected = khc_host.run_inproc_read("fw.apply", {}, state_dir=self.root, data_dir=self.root)
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected["error"]["code"], "E_BAD_REQUEST")

    def test_public_ip_preserves_v4_on_transient_v4_failure(self) -> None:
        now = {"t": 1_730_000_000.0}
        v4_state = {"val": "198.51.100.10"}
        v6_state = {"val": "2408:4005::10"}
        kernel = Kernel(
            self.paths,
            [],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
            clock=lambda: now["t"],
        )
        kernel.public_ip_fetcher = lambda: v4_state["val"]  # type: ignore[attr-defined]
        kernel.public_ipv6_fetcher = lambda: v6_state["val"]  # type: ignore[attr-defined]

        # 1) 首次双栈探测正常
        self.assertEqual(probe_public_ips(kernel), ("198.51.100.10", "2408:4005::10"))

        # 2) 1 小时后复探：IPv4 偶发失败（None），IPv6 变更为 ::20
        now["t"] += 3700.0
        v4_state["val"] = None
        v6_state["val"] = "2408:4005::20"
        primary, ipv6 = probe_public_ips(kernel)
        # publicIp 必须保留原 IPv4，绝不能被 IPv6 污染
        self.assertEqual(primary, "198.51.100.10")
        self.assertEqual(ipv6, "2408:4005::20")

        # 3) 短退避（121s，不是 3600s）后 IPv4 恢复，立即刷新新 IPv4
        now["t"] += 121.0
        v4_state["val"] = "203.0.113.55"
        self.assertEqual(probe_public_ips(kernel), ("203.0.113.55", "2408:4005::20"))


if __name__ == "__main__":
    unittest.main()
