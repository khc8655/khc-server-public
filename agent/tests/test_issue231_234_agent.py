"""回归测试：#231（Agent 正确性 N1-N9）与 #234（剩余执行效率）。"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest import mock

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from adapters.caddy_site import CaddySite
from adapters.host_ops import khc_host
from adapters.wireguard import WireGuard


def _load_host_ops_mod():
    spec = importlib.util.spec_from_file_location("_test231_host_ops", AGENT_DIR / "adapters" / "host_ops.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_HOST_OPS_MOD = _load_host_ops_mod()
HostOps = _HOST_OPS_MOD.HostOps
from khc import ops
from khc.adapters import Adapter, Ctx, RunResult, default_command_runner
from khc.kernel import Kernel
from khc.state import probe_public_ips
from khc.systemd import SystemdView
from khc.util import Paths, ValidationFailed, atomic_write, ensure_dir


class _FakeProc:
    def __init__(self, args: list[str], returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.args = args
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class Issue231And234Tests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-issue231-")
        self.root = self._tmp.name
        self.paths = Paths.from_env({"KHC_ROOT": self.root})
        self.paths.ensure_dirs()
        ops.invalidate_ops_cache()

    def tearDown(self) -> None:
        ops.invalidate_ops_cache()
        self._tmp.cleanup()

    def test_n1_systemctl_mutation_invalidates_systemd_view_with_default_runner(self) -> None:
        # 复现 N1：默认 runner + patch subprocess.run，start/stop 后紧邻的 unit_active 必须看到新状态
        unit_states = {"caddy.service": "inactive", "wg-quick@wg0.service": "active"}

        def fake_subproc(cmd, *args, **kwargs):
            argv = [str(x) for x in cmd]
            if argv[:3] == ["systemctl", "list-units", "--all"]:
                lines = [
                    f"  {name} loaded {state} running desc"
                    for name, state in unit_states.items()
                ]
                return _FakeProc(argv, 0, "\n".join(lines) + "\n")
            if len(argv) >= 3 and argv[0] == "systemctl" and argv[1] == "start":
                name = argv[2] if "." in argv[2] else f"{argv[2]}.service"
                unit_states[name] = "active"
                return _FakeProc(argv, 0, "")
            if len(argv) >= 3 and argv[0] == "systemctl" and argv[1] == "stop":
                name = argv[2] if "." in argv[2] else f"{argv[2]}.service"
                unit_states[name] = "inactive"
                return _FakeProc(argv, 0, "")
            return _FakeProc(argv, 0, "")

        view = SystemdView(ttl=60.0)
        ctx = Ctx(self.paths, command_runner=default_command_runner, systemd_view=view)
        with mock.patch("subprocess.run", side_effect=fake_subproc):
            self.assertFalse(ctx.unit_active("caddy"))
            ctx.unit_start("caddy")
            self.assertTrue(ctx.unit_active("caddy"), "unit_start 后 unit_active 不得返回 2s 旧缓存")

            self.assertTrue(ctx.unit_active("wg-quick@wg0.service"))
            ctx.unit_stop("wg-quick@wg0.service")
            self.assertFalse(ctx.unit_active("wg-quick@wg0.service"), "unit_stop 后 unit_active 不得仍返回 active")

    def test_n2_wireguard_uninstall_reads_fw_state_from_etc_fallback(self) -> None:
        adapter = WireGuard()
        etc_fw = os.path.join(self.paths.etc_dir, "khc-host")
        ensure_dir(etc_fw, 0o700)
        atomic_write(
            os.path.join(etc_fw, "fw.state.json"),
            json.dumps({"mode": "allowlist", "closePublicSsh": True, "rules": []}),
            mode=0o600,
        )
        ctx = Ctx(self.paths, command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""))
        with self.assertRaises(ValidationFailed) as raised:
            adapter.uninstall(ctx, purge=True)
        self.assertEqual(raised.exception.code, "ssh_lockout_risk")

    def test_n3_inflight_status_does_not_backfill_after_invalidate_and_failed_write_invalidates(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        version = {"v": 1}

        class SlowAdapter(Adapter):
            name = "slow"
            version = "1.0.0"
            requires_root = False
            actions = {"boom": {"mode": "sync", "write": True}}

            def render(self, ctx: Ctx, config: Mapping[str, Any]):
                return []

            def status(self, ctx: Ctx) -> dict[str, Any]:
                cur = version["v"]
                if cur == 1:
                    entered.set()
                    release.wait(timeout=3.0)
                return {"seq": cur}

            def action_boom(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
                version["v"] = 3
                raise RuntimeError("boom after partial write")

        kernel = Kernel(
            self.paths,
            [SlowAdapter()],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
            status_ttl=60.0,
            status_deadline=3.0,
        )
        try:
            # 1) 发起在途 status(seq=1)
            t1_res: dict[str, Any] = {}

            def _run_first() -> None:
                t1_res["entries"] = kernel.adapter_state_entries(force=False)

            t1 = threading.Thread(target=_run_first, daemon=True)
            t1.start()
            self.assertTrue(entered.wait(timeout=2.0))

            # 2) 在途期间写动作发生并失效缓存（v -> 2）
            version["v"] = 2
            kernel.invalidate_status_cache()

            # 3) 此时的新 /state 不得复用旧在途探测，应直接看到 seq=2
            fresh = kernel.adapter_state_entries(force=False)
            self.assertEqual(fresh[0]["status"]["seq"], 2)

            # 4) 放行旧在途探测，其完成后不得覆盖缓存里的 seq=2
            release.set()
            t1.join(timeout=2.0)
            after_old_finish = kernel.adapter_state_entries(force=False)
            self.assertEqual(after_old_finish[0]["status"]["seq"], 2)

            # 5) 写动作失败（抛异常）也必须在 finally 失效缓存，下一次读看到 seq=3
            with self.assertRaisesRegex(Exception, "boom after partial write"):
                kernel.handle_action("slow", "boom", {"idempotencyKey": "k-fail-1"})
            after_failed_write = kernel.adapter_state_entries(force=False)
            self.assertEqual(after_failed_write[0]["status"]["seq"], 3)
        finally:
            kernel.close()

    def test_n3_and_234_systemd_view_generation_single_flight_and_failed_units_cache(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        calls: list[list[str]] = []

        def fake_runner(argv: list[str], _timeout: float):
            calls.append(list(argv))
            if "--state=failed" in argv:
                return "broken.service loaded failed failed desc\n"
            if len(calls) == 1:
                entered.set()
                release.wait(timeout=2.0)
                return "caddy.service loaded inactive dead Caddy\n"
            return "caddy.service loaded active running Caddy\n"

        now = {"t": 100.0}
        view = SystemdView(ttl=2.0, failed_ttl=10.0, clock=lambda: now["t"], runner=fake_runner)

        # 并发两路 snapshot 命中 single-flight（只执行 1 次 list-units）
        results: list[Any] = []
        t_a = threading.Thread(target=lambda: results.append(view.snapshot()), daemon=True)
        t_b = threading.Thread(target=lambda: results.append(view.snapshot()), daemon=True)
        t_a.start()
        self.assertTrue(entered.wait(timeout=2.0))
        t_b.start()
        time.sleep(0.05)
        # 在途期间 invalidate：旧探测完成后不得污染缓存
        view.invalidate()
        release.set()
        t_a.join(timeout=2.0)
        t_b.join(timeout=2.0)
        self.assertEqual(len(calls), 1, "single-flight 应合并同代并发请求")
        self.assertTrue(view.unit_active("caddy"), "invalidate 后的查询应重新采集最新状态")

        # 超过 failed_ttl(10s) 后，failed_units 应走轻量 --state=failed 并缓存 10s
        calls.clear()
        now["t"] += 11.0
        self.assertEqual(view.failed_units(), ["broken.service"])
        self.assertEqual(len(calls), 1)
        self.assertIn("--state=failed", calls[0])
        now["t"] += 5.0
        self.assertEqual(view.failed_units(), ["broken.service"])
        self.assertEqual(len(calls), 1, "failed_units 10s 缓存期内应零子进程")

    def test_n4_fingerprints_detect_wg_and_sshd_config_changes(self) -> None:
        host_ops = HostOps()
        kernel = Kernel(
            self.paths,
            [host_ops],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
        )
        try:
            ctx = Ctx(self.paths, command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""))
            state = {"mode": "allowlist", "rev": "r1", "closePublicSsh": True, "pending": None}
            sig_before = kernel._ports_and_manifests_sig()
            fp_before = host_ops._fw_sync_fingerprint(ctx, state)

            wg_dir = os.path.join(self.paths.etc_dir, "wireguard")
            ensure_dir(wg_dir, 0o700)
            atomic_write(os.path.join(wg_dir, "wg0.conf"), "[Interface]\nAddress = 10.99.0.1/24\n", mode=0o600)

            sig_after_wg = kernel._ports_and_manifests_sig()
            fp_after_wg = host_ops._fw_sync_fingerprint(ctx, state)
            self.assertNotEqual(sig_before, sig_after_wg)
            self.assertNotEqual(fp_before, fp_after_wg)

            ssh_dir = os.path.join(self.paths.etc_dir, "ssh")
            ensure_dir(ssh_dir, 0o755)
            atomic_write(os.path.join(ssh_dir, "sshd_config"), "Port 2222\n", mode=0o644)

            self.assertNotEqual(sig_after_wg, kernel._ports_and_manifests_sig())
            self.assertNotEqual(fp_after_wg, host_ops._fw_sync_fingerprint(ctx, state))
        finally:
            kernel.close()

    def test_n5_bad_pyc_magic_falls_back_and_recompiles(self) -> None:
        adapter = HostOps()
        ctx = Ctx(self.paths, command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""))
        adapter._ensure_local_script(ctx)
        pyc = adapter.pyc_path(ctx)
        self.assertTrue(os.path.isfile(pyc))
        self.assertTrue(adapter._pyc_magic_ok(pyc))

        # 模拟 Python 升级后魔数不匹配
        with open(pyc, "wb") as fh:
            fh.write(b"\x00\x00\x00\x00" + b"stale-bytecode")
        self.assertFalse(adapter._pyc_magic_ok(pyc))
        self.assertEqual(adapter._exec_script_path(ctx), adapter.script_path(ctx))

        # 再次 _ensure_local_script 必须自动重编出合法魔数的 .pyc
        adapter._ensure_local_script(ctx)
        self.assertTrue(adapter._pyc_magic_ok(pyc))
        self.assertEqual(adapter._exec_script_path(ctx), pyc)

    def test_n6_inproc_read_soft_timeout_and_split_semaphores(self) -> None:
        adapter = HostOps()
        # 读/写/fw 三个信号量必须彼此独立
        self.assertIsNot(adapter._read_sem, adapter._write_sem)
        self.assertIsNot(adapter._write_sem, adapter._fw_sem)
        self.assertIsNot(adapter._read_sem, adapter._fw_sem)

        release = threading.Event()

        def slow_inproc(verb, params=None, **kwargs):
            release.wait(timeout=3.0)
            return khc_host.ok({"slow": True})

        ctx = Ctx(
            self.paths,
            command_runner=default_command_runner,
            deadline=time.monotonic() + 0.25,
        )
        try:
            real_mod = _HOST_OPS_MOD._khc_host_module()
            with mock.patch.object(real_mod, "run_inproc_read", side_effect=slow_inproc):
                res = adapter.action_call(ctx, {"params": {"target": "self", "verb": "version", "params": {}}})
            self.assertFalse(res["ok"])
            self.assertEqual(res["error"]["code"], "E_TIMEOUT")
        finally:
            release.set()

    def test_n7_host_ops_lock_domains_for_install_uninstall_and_net_svc(self) -> None:
        adapter = HostOps()
        self.assertEqual(adapter.lock_domain("install", {}, {}), "net")
        self.assertEqual(adapter.lock_domain("uninstall", {}, {}), "net")
        self.assertEqual(
            adapter.lock_domain("call", {"params": {"verb": "svc.restart", "params": {"unit": "caddy.service"}}}, {}),
            "net",
        )
        self.assertEqual(
            adapter.lock_domain("call", {"params": {"verb": "svc.restart", "params": {"unit": "wg-quick@wg0.service"}}}, {}),
            "net",
        )
        self.assertEqual(
            adapter.lock_domain("call", {"params": {"verb": "svc.restart", "params": {"unit": "khc-forward-ssh.service"}}}, {}),
            "net",
        )
        self.assertEqual(
            adapter.lock_domain("call", {"params": {"verb": "svc.restart", "params": {"unit": "cron.service"}}}, {}),
            "host",
        )
        self.assertEqual(
            adapter.lock_domain("call_task", {"params": {"verb": "tune.swap", "params": {}}}, {}),
            "host",
        )

    def test_n8_on_ports_changed_respects_deadline(self) -> None:
        adapter = HostOps()
        state_dir = adapter.self_state_dir(Ctx(self.paths))
        ensure_dir(state_dir, 0o700)
        atomic_write(
            os.path.join(state_dir, "fw.state.json"),
            json.dumps({"mode": "allowlist", "rev": "r1", "closePublicSsh": False, "pending": None}),
            mode=0o600,
        )
        expired_ctx = Ctx(
            self.paths,
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout="{}"),
            deadline=time.monotonic() - 1.0,
        )
        report = adapter.on_ports_changed(expired_ctx)
        self.assertIsNotNone(report)
        assert report is not None
        self.assertTrue(report.get("degraded"))

        seen_timeouts: list[float] = []

        def fake_runner(cmd, **kw):
            seen_timeouts.append(float(kw.get("timeout", 0)))
            return RunResult(cmd=list(cmd), rc=0, stdout=json.dumps({"ok": True, "v": khc_host.SCRIPT_VERSION, "data": {"synced": True}}))

        bounded_ctx = Ctx(self.paths, command_runner=fake_runner, deadline=time.monotonic() + 5.0)
        report2 = adapter.on_ports_changed(bounded_ctx)
        self.assertEqual(report2, {"synced": True})
        self.assertEqual(len(seen_timeouts), 1)
        self.assertLessEqual(seen_timeouts[0], 6.0)

    def test_n9_and_234_dual_stack_cold_start_v6_preservation_and_swr(self) -> None:
        now = {"t": 1_000.0}
        v4 = {"val": None}
        v6 = {"val": "2408:4005::10"}
        kernel = Kernel(
            self.paths,
            [],
            command_runner=lambda cmd, **kw: RunResult(cmd=list(cmd), rc=0, stdout=""),
            clock=lambda: now["t"],
        )
        kernel.public_ip_fetcher = lambda: v4["val"]  # type: ignore[attr-defined]
        kernel.public_ipv6_fetcher = lambda: v6["val"]  # type: ignore[attr-defined]

        # 1) 冷启动有 IPv4 默认路由时 v4 失败、v6 成功 -> 走负 TTL（last_ok=False），121s 后可重探到 v4
        with mock.patch("khc.state._has_ipv4_default_route", return_value=True):
            self.assertEqual(probe_public_ips(kernel), ("2408:4005::10", "2408:4005::10"))
            self.assertFalse(kernel._public_ip_cache["last_ok"])  # type: ignore[attr-defined]
            now["t"] += 121.0
            v4["val"] = "198.51.100.5"
            self.assertEqual(probe_public_ips(kernel), ("198.51.100.5", "2408:4005::10"))
            self.assertTrue(kernel._public_ip_cache["last_ok"])  # type: ignore[attr-defined]

            # 2) IPv6 偶发失败时保留旧 IPv6，不清空
            now["t"] += 3700.0
            v6["val"] = None
            self.assertEqual(probe_public_ips(kernel), ("198.51.100.5", "2408:4005::10"))

            # 3) SWR 模式在 TTL 到期时立刻返回缓存值，不阻塞等待慢探测
            now["t"] += 3700.0
            gate = threading.Event()

            def slow_v4():
                gate.wait(timeout=3.0)
                return "203.0.113.99"

            kernel.public_ip_fetcher = slow_v4  # type: ignore[attr-defined]
            t0 = time.monotonic()
            primary, ipv6 = probe_public_ips(kernel, swr=True, wait_timeout=2.0)
            elapsed = time.monotonic() - t0
            gate.set()
            self.assertEqual((primary, ipv6), ("198.51.100.5", "2408:4005::10"))
            self.assertLess(elapsed, 0.3, "SWR 命中旧值时不得同步阻塞等待 0.8s")

    def test_234_inproc_status_reuses_systemd_view_and_ops_user_mode_and_caddy_tls_cache(self) -> None:
        # 1) 进程内 status 复用 Agent 的 SystemdView 与 ops 缓存（不触发额外 systemctl）
        view_calls: list[list[str]] = []
        view = SystemdView(
            ttl=60.0,
            runner=lambda argv, _t: (
                view_calls.append(list(argv)),
                "khc-agent.service loaded active running Agent\ncaddy.service loaded active running Caddy\n",
            )[1],
        )
        view.snapshot()
        self.assertEqual(len(view_calls), 1)
        with mock.patch("subprocess.run", side_effect=AssertionError("进程内 status 复用缓存不应再起 systemctl")):
            ops.collect_ops(self.paths, force=False, systemd_view=view)
            res = khc_host.run_inproc_read(
                "status",
                {},
                state_dir=os.path.join(self.paths.data_dir, "host-ops", "fw-state"),
                data_dir=self.paths.data_dir,
                systemd_view=view,
            )
        self.assertTrue(res["ok"], res)
        self.assertEqual(len(view_calls), 1)

        # 2) B10：ops._systemd(user_mode=True) 回退路径带 --user
        seen: list[list[str]] = []
        with mock.patch("khc.ops._systemctl_stdout", side_effect=lambda argv: (seen.append(list(argv)), "active\ninactive\n")[1]):
            ops._systemd(user_mode=True)
        self.assertTrue(all(cmd[:2] == ["systemctl", "--user"] for cmd in seen), seen)

        # 3) CaddySite._caddy_config_sig 按签名缓存片段文本解析，不重复 read_text
        caddy = CaddySite()
        atomic_write(self.paths.caddyfile, f"import {self.paths.caddy_dir}/*.caddy\n", mode=0o644)
        snippet = os.path.join(self.paths.caddy_dir, "khc-sites.caddy")
        cert = os.path.join(self.paths.etc_dir, "cert.pem")
        key = os.path.join(self.paths.etc_dir, "key.pem")
        atomic_write(cert, "cert", mode=0o644)
        atomic_write(key, "key", mode=0o600)
        atomic_write(snippet, f"a.example.com {{\n  tls {cert} {key}\n}}\n", mode=0o644)
        ctx = Ctx(self.paths)
        sig1 = caddy._caddy_config_sig(ctx, self.paths.caddyfile)
        with mock.patch("adapters.caddy_site.read_text", side_effect=AssertionError("未变更片段不应重复 read_text")):
            sig2 = caddy._caddy_config_sig(ctx, self.paths.caddyfile)
        self.assertEqual(sig1, sig2)


if __name__ == "__main__":
    unittest.main()
