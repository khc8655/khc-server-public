"""``/state`` 组装单测：主机信息、已生效 rev、适配器状态隔离、端口列表。"""

from __future__ import annotations

import os
import tempfile
import time
import unittest
from unittest import mock

from khc import Adapter, File
from khc.state import (
    _has_global_ipv6,
    agent_info,
    build_snapshot,
    build_state,
    host_info,
    is_routable_public_ip,
    probe_public_ip,
    probe_public_ips,
    tasks_summary,
)

from .support import FakeRunner, make_kernel, make_paths


class PortAdapter(Adapter):
    name = "statusapp"
    version = "2.3.4"
    api = 1
    ports = [("tcp", "port")]
    schema = {
        "type": "object",
        "properties": {"port": {"type": "integer", "default": 19300}},
    }

    def render(self, ctx, config):
        path = os.path.join(ctx.paths.app_config_dir(self.name), "statusapp.conf")
        return [File(path, f"port={config['port']}\n")]


class ModeAdapter(Adapter):
    name = "wireguard"
    version = "0.0.1"
    api = 1
    schema = {}

    def render(self, ctx, config):
        return []

    def state_summary(self, applied_config):
        if not isinstance(applied_config, dict):
            return {}
        return {"mode": "caddy" if applied_config.get("enabled") is False else "wg"}


class BrokenStatusAdapter(Adapter):
    name = "broken"
    version = "0.0.1"
    api = 1
    schema = {}

    def render(self, ctx, config):
        return []

    def status(self, ctx):
        raise RuntimeError("status exploded")


class StateTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-state-")
        self.paths = make_paths(self._tmp.name)
        self.runner = FakeRunner()
        self.kernel = make_kernel(
            self.paths,
            [PortAdapter(), BrokenStatusAdapter(), ModeAdapter()],
            runner=self.runner,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_host_info_shape(self) -> None:
        info = host_info(self.paths)
        self.assertEqual(
            set(info.keys()),
            {"hostname", "os", "kernel", "uptime", "load", "disk", "mem"},
        )
        self.assertIsInstance(info["hostname"], str)
        self.assertIsInstance(info["os"], str)
        self.assertIsInstance(info["kernel"], str)
        self.assertIsInstance(info["disk"], dict)
        self.assertGreater(info["disk"]["total"], 0)
        self.assertGreaterEqual(info["disk"]["percent"], 0)

    def test_build_state_reflects_applied_rev_status_and_ports(self) -> None:
        self.kernel.handle_action(
            "statusapp",
            "apply",
            {"config": {"port": 19300}, "expectRev": 4, "idempotencyKey": "state-apply"},
        )
        state = build_state(self.kernel)
        self.assertTrue(state["ok"])
        entry = next(item for item in state["adapters"] if item["name"] == "statusapp")
        self.assertEqual(entry["version"], "2.3.4")
        self.assertEqual(entry["appliedRev"], 4)
        self.assertEqual(entry["status"], {})
        self.assertEqual(state["ports"], [{"proto": "tcp", "port": 19300, "app": "statusapp"}])

        broken = next(item for item in state["adapters"] if item["name"] == "broken")
        self.assertIn("error", broken["status"])
        self.assertIn("status exploded", broken["status"]["error"])

    def test_build_state_without_applied(self) -> None:
        state = build_state(self.kernel)
        entry = next(item for item in state["adapters"] if item["name"] == "statusapp")
        self.assertIsNone(entry["appliedRev"])
        self.assertEqual(state["ports"], [])

    def test_build_state_force_bypasses_ops_cache(self) -> None:
        """``force=True`` 必须把 force 透传给 collect_ops 的 5 秒缓存。

        真机背景（2026-11-16 U1）：写操作成功后前端立刻重拉 /state 想把失败计数刷新，
        但落到 ops 缓存窗口里会读到旧值 —— 表现为「重启成功了，计数还是旧的」。
        这条用例锁住 state.py → ops.py 的 force 传递，别在重构时丢掉。
        """

        with mock.patch("khc.state.collect_ops", return_value={"collectedAt": 1}) as patched:
            build_state(self.kernel, force=True)
            self.assertIs(patched.call_args.kwargs.get("force"), True)

            patched.reset_mock()
            build_state(self.kernel)
            self.assertIs(patched.call_args.kwargs.get("force"), False)

    def test_agent_info_d7_version_and_server_time(self) -> None:
        before = int(time.time())
        state = build_state(self.kernel)
        after = int(time.time())
        agent = state["agent"]
        self.assertEqual(agent["version"], self.kernel.version)
        self.assertIsInstance(agent["serverTime"], int)
        self.assertGreaterEqual(agent["serverTime"], before - 1)
        self.assertLessEqual(agent["serverTime"], after + 1)
        # 未配置 WireGuard 时不返回 mode（可选字段）
        self.assertNotIn("mode", agent)
        self.assertEqual(agent_info(self.kernel)["version"], self.kernel.version)

    def test_state_and_snapshot_include_empty_tasks(self) -> None:
        empty = {"items": [], "total": 0, "truncated": False}
        self.assertEqual(build_state(self.kernel)["tasks"], empty)
        self.assertEqual(build_snapshot(self.kernel)["tasks"], empty)

    def test_tasks_summary_tolerates_old_kernel(self) -> None:
        # 老内核没有 tasks 管理器时不能抛异常；字段降级为空列表。
        self.assertEqual(
            tasks_summary(object()),
            {"items": [], "total": 0, "truncated": False},
        )

    def test_agent_mode_derived_from_wireguard_enabled(self) -> None:
        self.kernel.store.set_applied("wireguard", 1, {"enabled": False, "interface": {"name": "wg0"}})
        self.assertEqual(build_state(self.kernel)["agent"]["mode"], "caddy")
        self.kernel.store.set_applied("wireguard", 2, {"enabled": True})
        self.assertEqual(build_state(self.kernel)["agent"]["mode"], "wg")
        # 缺省 enabled = true（向后兼容旧配置）
        self.kernel.store.set_applied("wireguard", 3, {"interface": {"name": "wg0"}})
        self.assertEqual(build_state(self.kernel)["agent"]["mode"], "wg")
        self.kernel.store.clear_app("wireguard")
        self.assertNotIn("mode", build_state(self.kernel)["agent"])

    def test_adapter_state_entries_runs_concurrently_and_preserves_order(self) -> None:
        class SlowAdapter(Adapter):
            api = 1
            version = "1.0.0"
            schema = {}

            def __init__(self, app_name: str, *, fail: bool = False) -> None:
                self.name = app_name
                self._fail = fail

            def render(self, ctx, config):
                return []

            def status(self, ctx):
                time.sleep(0.09)
                if self._fail:
                    raise RuntimeError("boom")
                return {"app": self.name}

        kernel = make_kernel(
            self.paths,
            [SlowAdapter("a1"), SlowAdapter("a2", fail=True), SlowAdapter("a3")],
            runner=self.runner,
        )
        started = time.monotonic()
        state = build_state(kernel)
        elapsed = time.monotonic() - started

        self.assertLess(elapsed, 0.22)
        self.assertEqual([item["name"] for item in state["adapters"]], ["a1", "a2", "a3"])
        self.assertEqual(state["adapters"][0]["status"], {"app": "a1"})
        self.assertIn("boom", state["adapters"][1]["status"]["error"])
        self.assertEqual(state["adapters"][2]["status"], {"app": "a3"})

    def test_public_ip_cached_and_force_reprobed(self) -> None:
        clock = [1000.0]
        calls: list[str] = []

        def fake_fetcher() -> str:
            calls.append("hit")
            return "203.0.113.10\n" if len(calls) == 1 else "2001:db8::10"

        kernel = make_kernel(
            self.paths,
            [ModeAdapter()],
            runner=self.runner,
            clock=lambda: clock[0],
            public_ip_fetcher=fake_fetcher,
        )
        first = build_state(kernel)
        self.assertEqual(first["host"].get("publicIp"), "203.0.113.10")
        self.assertEqual(len(calls), 1)

        # 缓存有效期内不重复触发外部探测（包括未满 60 秒的 force）
        clock[0] += 30.0
        second = build_state(kernel, force=True)
        self.assertEqual(second["host"].get("publicIp"), "203.0.113.10")
        self.assertEqual(len(calls), 1)

        # force 且超过 60 秒允许后台触发刷新，且已有缓存值时通过 SWR 立即返回不阻塞
        clock[0] += 65.0
        third = build_state(kernel, force=True)
        self.assertEqual(third["host"].get("publicIp"), "203.0.113.10")
        ev = kernel._public_ip_cache.get("event")  # type: ignore[attr-defined]
        if ev is not None:
            ev.wait(timeout=2.0)
        self.assertEqual(len(calls), 2)
        fourth = build_state(kernel)
        self.assertEqual(fourth["host"].get("publicIp"), "2001:db8::10")

        # /snapshot 10 秒轮询绝不触发公网 IP 探测
        clock[0] += 4000.0
        snap = build_snapshot(kernel)
        self.assertNotIn("publicIp", snap["host"])
        self.assertEqual(len(calls), 2)

    def test_public_ip_rejects_private_and_invalid_addresses(self) -> None:
        self.assertEqual(is_routable_public_ip(" 198.51.100.7 \n"), "198.51.100.7")
        for bad in (
            "127.0.0.1",
            "10.0.0.5",
            "172.16.0.1",
            "192.168.1.2",
            "100.64.1.1",
            "169.254.169.254",
            "::1",
            "fe80::1",
            "fc00::1",
            "not-an-ip",
            "",
        ):
            self.assertIsNone(is_routable_public_ip(bad))
        kernel = make_kernel(
            self.paths,
            [ModeAdapter()],
            runner=self.runner,
            public_ip_fetcher=lambda: "10.10.0.2",
        )
        state = build_state(kernel)
        self.assertNotIn("publicIp", state["host"])

    def test_public_ip_slow_fetcher_does_not_block_state(self) -> None:
        def slow_fetcher() -> str:
            time.sleep(0.18)
            return "198.51.100.42"

        kernel = make_kernel(
            self.paths,
            [ModeAdapter()],
            runner=self.runner,
            public_ip_fetcher=slow_fetcher,
        )
        with mock.patch("khc.state.PUBLIC_IP_WAIT_TIMEOUT", 0.02):
            t0 = time.monotonic()
            first = build_state(kernel)
            elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.15)
        self.assertNotIn("publicIp", first["host"])
        time.sleep(0.22)
        second = build_state(kernel)
        self.assertEqual(second["host"].get("publicIp"), "198.51.100.42")
        self.assertEqual(probe_public_ip(kernel), "198.51.100.42")

    def test_dual_stack_ipv6_probing_and_proc_inet6_gate(self) -> None:
        # 1) _has_global_ipv6：不存在 if_inet6（ipv6.disable=1）或仅 loopback / link-local 时返回 False；存在公网 IPv6 时返回 True
        empty_proc = os.path.join(self.paths.root, "proc_no_v6")
        os.makedirs(os.path.join(empty_proc, "net"), exist_ok=True)
        self.assertFalse(_has_global_ipv6(empty_proc))
        net_dir = os.path.join(self.paths.root, "proc_v6", "net")
        os.makedirs(net_dir, exist_ok=True)
        inet6 = os.path.join(net_dir, "if_inet6")
        with open(inet6, "w", encoding="ascii") as handle:
            handle.write("00000000000000000000000000000001 01 80 10 80       lo\n")
            handle.write("fe800000000000000000000000000001 02 40 20 80     eth0\n")
        self.assertFalse(_has_global_ipv6(os.path.join(self.paths.root, "proc_v6")))

        with open(inet6, "a", encoding="ascii") as handle:
            handle.write("24084005000000000000000000000088 02 40 00 80     eth0\n")
        self.assertTrue(_has_global_ipv6(os.path.join(self.paths.root, "proc_v6")))

        # 2) 双栈节点：simultaneous publicIp (v4) + publicIpv6 (v6)
        dual_kernel = make_kernel(
            self.paths,
            [ModeAdapter()],
            runner=self.runner,
            public_ip_fetcher=lambda: "198.51.100.10",
        )
        dual_kernel.public_ipv6_fetcher = lambda: "2408:4005::10"  # type: ignore[attr-defined]
        dual_state = build_state(dual_kernel)
        self.assertEqual(dual_state["host"].get("publicIp"), "198.51.100.10")
        self.assertEqual(dual_state["host"].get("publicIpv6"), "2408:4005::10")
        self.assertEqual(probe_public_ips(dual_kernel), ("198.51.100.10", "2408:4005::10"))

        # 3) 纯 IPv6 节点（v4 无返回）：publicIp 与 publicIpv6 同为 IPv6
        v6_kernel = make_kernel(
            self.paths,
            [ModeAdapter()],
            runner=self.runner,
            public_ip_fetcher=lambda: None,
        )
        v6_kernel.public_ipv6_fetcher = lambda: "2408:4005::88"  # type: ignore[attr-defined]
        v6_state = build_state(v6_kernel)
        self.assertEqual(v6_state["host"].get("publicIp"), "2408:4005::88")
        self.assertEqual(v6_state["host"].get("publicIpv6"), "2408:4005::88")

    def test_build_state_includes_non_empty_adapter_capabilities(self) -> None:
        class CapAdapter(ModeAdapter):
            name = "wg-cap"
            capabilities = {"pkgInstall": True}

        kernel = make_kernel(
            self.paths,
            [ModeAdapter(), CapAdapter()],
            runner=self.runner,
        )
        state = build_state(kernel)
        by_name = {item["name"]: item for item in state["adapters"]}
        self.assertNotIn("capabilities", by_name[ModeAdapter.name])
        self.assertEqual(by_name["wg-cap"].get("capabilities"), {"pkgInstall": True})


if __name__ == "__main__":
    unittest.main()
