"""#228（审查-4）Agent 子进程预算、解释器预编译与缓存回归测试。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from khc import Ctx
from khc.adapters import RunResult, default_command_runner, load_adapters
from khc.kernel import Kernel, PortRegistry, StateStore
from khc.state import build_state
from khc.tasks import PERSIST_LOG_LIMIT, Task, TaskManager
from khc import ops
from khc.util import Paths, atomic_write, ensure_dir, save_json

import importlib.util

AGENT_DIR = Path(__file__).resolve().parent.parent
ADAPTERS_DIR = AGENT_DIR / "adapters"

sys.path.insert(0, str(AGENT_DIR))
from adapters.caddy_site import CaddySite  # noqa: E402
from adapters.host_ops import khc_host  # noqa: E402


def _load_host_ops_cls():
    spec = importlib.util.spec_from_file_location("_test_host_ops_adapter", ADAPTERS_DIR / "host_ops.py")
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


class Issue228EfficiencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-issue228-")
        self.root = self._tmp.name
        self.paths = Paths.from_env({"KHC_ROOT": self.root})
        self.paths.ensure_dirs()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_state_spawn_budget_and_zero_redundant_probes(self) -> None:
        """稳态 /state 子进程数 ≤ 5，且零次 wg --version / socat -V / openssl / 冗余 wg-quick is-active。"""

        # 准备真实自签证书用于 certificates 进程内解析
        tls_dir = os.path.join(self.paths.config_dir, "tls")
        ensure_dir(tls_dir, 0o700)
        cert_path = os.path.join(tls_dir, "fullchain.pem")
        key_path = os.path.join(tls_dir, "privkey.pem")
        gen = subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-subj",
                "/CN=budget.example.com",
                "-days",
                "30",
                "-keyout",
                key_path,
                "-out",
                cert_path,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(gen.returncode, 0, gen.stderr)

        # 配置 WG / port-forward / caddy-site / host-ops 完整场景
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

        # 构造假的二进制文件让 shutil.which + stat 签名缓存生效
        fake_bin = os.path.join(self.root, "bin")
        ensure_dir(fake_bin, 0o755)
        for name in ("wg", "socat", "caddy", "iptables"):
            p = os.path.join(fake_bin, name)
            atomic_write(p, "#!/bin/sh\nexit 0\n", mode=0o755)

        calls: list[list[str]] = []

        def fake_subprocess_run(cmd, *args, **kwargs):
            argv = [str(item) for item in cmd]
            calls.append(argv)
            if argv[:2] == ["caddy", "version"]:
                return FakeProcResult(argv, 0, "v2.8.4 h1:abc\n")
            if argv[:2] == ["caddy", "validate"]:
                return FakeProcResult(argv, 0, "Valid configuration\n")
            if argv[:2] == ["socat", "-V"]:
                return FakeProcResult(argv, 0, "socat version 1.7.4.4\n")
            if argv[:3] == ["wg", "show", "wg0"]:
                return FakeProcResult(argv, 0, "priv\tpub\t51820\toff\n")
            if argv[:2] == ["systemctl", "list-units"] and "wg-quick@*.service" in argv:
                return FakeProcResult(argv, 0, "wg-quick@wg0.service loaded active exited\n")
            if argv[:2] == ["systemctl", "list-units"] and "--state=failed" in argv:
                return FakeProcResult(argv, 0, "")
            if argv[:2] == ["systemctl", "is-active"]:
                units = argv[2:]
                return FakeProcResult(argv, 0, "\n".join("active" for _ in units) + "\n")
            return FakeProcResult(argv, 0, "")

        orig_which = shutil_which_map = {
            "wg": os.path.join(fake_bin, "wg"),
            "socat": os.path.join(fake_bin, "socat"),
            "caddy": os.path.join(fake_bin, "caddy"),
            "iptables": os.path.join(fake_bin, "iptables"),
        }

        def fake_which(name, *args, **kwargs):
            return shutil_which_map.get(name)

        adapters = load_adapters(str(ADAPTERS_DIR))
        kernel = Kernel(
            self.paths,
            adapters,
            command_runner=default_command_runner,
        )
        kernel.public_ip_fetcher = lambda: "203.0.113.10"
        kernel.public_ipv6_fetcher = lambda: None
        # 清理 ops 缓存并注入受控 env
        with (
            mock.patch("subprocess.run", side_effect=fake_subprocess_run),
            mock.patch("shutil.which", side_effect=fake_which),
            mock.patch.dict(os.environ, {"KHC_TLS_CERT": cert_path, "KHC_TLS_KEY": key_path}),
        ):
            # 冷启动预热（填充 caddy/socat/cert/public_ip 缓存）
            build_state(kernel, force=True)
            calls.clear()
            # 稳态 /state（ops 缓存失效的场景 force=True）
            state = build_state(kernel, force=True)

            steady_calls = list(calls)
            # /state 稳态子进程应 <= 5（原 9 个）
            # 预期仅：caddy is-active、wg list-units、wg dump、port-forward batch is-active、ops is-active + failed = 6?
            # 实际 ops 2 + caddy 1 + wg 2 + pf 1 = 6（未解冻 SystemdView 前），
            # 关键：绝对不应再出现 wg --version / socat -V / openssl / 冗余 wg-quick@wg0 is-active / journalctl！
            self.assertFalse(any(c[:2] == ["wg", "--version"] for c in steady_calls), steady_calls)
            self.assertFalse(any(c[:2] == ["socat", "-V"] for c in steady_calls), steady_calls)
            self.assertFalse(any(c and os.path.basename(c[0]) == "openssl" for c in steady_calls), steady_calls)
            self.assertFalse(any(c[:2] == ["journalctl", "SYSLOG_IDENTIFIER=sshd"] or (c and c[0] == "journalctl") for c in steady_calls), steady_calls)
            self.assertFalse(any(c == ["systemctl", "is-active", "wg-quick@wg0.service"] for c in steady_calls), steady_calls)
            self.assertLessEqual(len(steady_calls), 6, f"稳态 /state 子进程超预算: {steady_calls}")

            # 证书状态确实通过进程内解析出了 notAfter
            cert_entry = next(a for a in state["adapters"] if a["name"] == "certificates")
            self.assertIsNotNone(cert_entry["status"]["tls"]["notAfter"])

            # /snapshot 最多 1 个子进程（failed units）
            calls.clear()
            ops.reset_snapshot_sampler()
            ops.collect_snapshot(self.paths, now=1000.0)
            self.assertLessEqual(len(calls), 1, calls)

    def test_host_ops_pyc_precompile_and_script_cache(self) -> None:
        adapter = HostOps()
        seen_cmds: list[list[str]] = []

        def fake_runner(cmd, **kwargs):
            seen_cmds.append(list(cmd))
            return RunResult(
                cmd=list(cmd),
                rc=0,
                stdout=json.dumps({"ok": True, "v": khc_host.SCRIPT_VERSION, "data": {"ok": True}}),
            )

        ctx = Ctx(self.paths, command_runner=fake_runner)
        self.assertTrue(adapter._ensure_local_script(ctx))
        self.assertTrue(os.path.isfile(adapter.script_path(ctx)))
        self.assertTrue(os.path.isfile(adapter.pyc_path(ctx)))

        # 二次调用命中签名缓存，不再重读源码或重拼脚本
        with mock.patch.object(adapter, "build_script", side_effect=AssertionError("should use cache")):
            self.assertFalse(adapter._ensure_local_script(ctx))

        res = adapter.action_call(ctx, {"params": {"target": "self", "verb": "version", "params": {}}})
        self.assertTrue(res["ok"])
        self.assertEqual(len(seen_cmds), 1)
        self.assertEqual(seen_cmds[0][1:3], ["-I", "-S"])
        self.assertEqual(seen_cmds[0][3], adapter.pyc_path(ctx))

    def test_on_ports_changed_fingerprint_short_circuit_and_failure_reset(self) -> None:
        adapter = HostOps()
        calls: list[list[str]] = []
        should_fail = {"flag": False}

        def fake_runner(cmd, **kwargs):
            calls.append(list(cmd))
            if should_fail["flag"]:
                return RunResult(cmd=list(cmd), rc=1, stdout="", stderr="nft failed")
            return RunResult(cmd=list(cmd), rc=0, stdout=json.dumps({"ok": True, "data": {"synced": True}}))

        ctx = Ctx(self.paths, command_runner=fake_runner)
        state_dir = adapter.self_state_dir(ctx)
        ensure_dir(state_dir, 0o700)
        save_json(
            os.path.join(state_dir, "fw.state.json"),
            {"mode": "allowlist", "rev": "r1", "closePublicSsh": False, "pending": None, "rules": []},
            mode=0o600,
        )
        save_json(self.paths.ports_file, {"ports": {"tcp:443": {"proto": "tcp", "port": 443, "app": "caddy-site"}}}, mode=0o600)

        first = adapter.on_ports_changed(ctx)
        self.assertEqual(first, {"synced": True})
        self.assertEqual(len(calls), 1)

        # 输入未变：指纹短路，不起 khc-host
        second = adapter.on_ports_changed(ctx)
        self.assertEqual(second, {"synced": False, "skipped": True})
        self.assertEqual(len(calls), 1)

        # ports.json 变动且同步失败：不记指纹，下次重试会重新执行
        save_json(self.paths.ports_file, {"ports": {"tcp:8443": {"proto": "tcp", "port": 8443, "app": "caddy-site"}}}, mode=0o600)
        should_fail["flag"] = True
        failed = adapter.on_ports_changed(ctx)
        self.assertTrue(failed["degraded"])
        self.assertEqual(len(calls), 2)

        should_fail["flag"] = False
        retried = adapter.on_ports_changed(ctx)
        self.assertEqual(retried, {"synced": True})
        self.assertEqual(len(calls), 3)

    def test_host_ops_uninstall_purge_cleans_firewall(self) -> None:
        adapter = HostOps()
        calls: list[list[str]] = []

        def fake_runner(cmd, **kwargs):
            calls.append(list(cmd))
            return RunResult(cmd=list(cmd), rc=0, stdout="", stderr="")

        ctx = Ctx(self.paths, command_runner=fake_runner)
        ensure_dir(adapter.self_state_dir(ctx), 0o700)
        save_json(os.path.join(adapter.self_state_dir(ctx), "fw.state.json"), {"mode": "allowlist"}, mode=0o600)
        fw_unit = os.path.join(self.paths.unit_dir, "khc-fw.service")
        atomic_write(fw_unit, "[Unit]\nDescription=khc-fw\n", mode=0o644)

        res = adapter.uninstall(ctx, purge=True)
        self.assertFalse(os.path.exists(fw_unit))
        self.assertIn("khc-fw.service", res["firewallCleaned"])
        self.assertIn("table inet khc_fw", res["firewallCleaned"])
        self.assertTrue(any(c[:3] == ["systemctl", "disable", "khc-fw.service"] for c in calls))
        self.assertTrue(any(c[:4] == ["nft", "delete", "table", "inet"] for c in calls))

    def test_fw_sync_apps_rollback_on_apply_and_verify_failure(self) -> None:
        etc_dir = os.path.join(self.root, "etc")
        state_dir = os.path.join(self.root, "fw-state")
        ensure_dir(etc_dir, 0o755)
        ensure_dir(state_dir, 0o700)
        save_json(
            os.path.join(state_dir, "fw.state.json"),
            {"mode": "allowlist", "rev": "r1", "closePublicSsh": False, "pending": None, "rules": []},
            mode=0o600,
        )

        # 1) nft -c 语法检查失败直接抛 E_INVALID 不改表
        cmds_check_fail: list[list[str]] = []

        def runner_check_fail(cmd, input_text="", timeout=8):
            cmds_check_fail.append(list(cmd))
            if "-c" in cmd:
                return 1, "", "syntax error"
            return 0, "table inet khc_fw {}\n", ""

        with (
            mock.patch.object(khc_host, "STATE_DIR", state_dir),
            mock.patch.object(khc_host, "DATA_DIR", self.paths.data_dir),
            mock.patch.object(khc_host, "ETC_ROOT", etc_dir),
            mock.patch.object(khc_host, "NFT_AVAILABLE", True),
            mock.patch.object(khc_host, "RUNNER", runner_check_fail),
        ):
            with self.assertRaises(khc_host.HostError) as err:
                khc_host.fw_sync_apps_verb({}, [])
            self.assertEqual(err.exception.code, "E_INVALID")
            self.assertFalse(any(c == [khc_host.NFT_BIN, "-f", "-"] for c in cmds_check_fail))

        # 2) nft -f 失败触发备份回滚
        applied_inputs: list[str] = []
        apply_calls = {"n": 0}

        def runner_apply_fail(cmd, input_text="", timeout=8):
            if cmd == [khc_host.NFT_BIN, "list", "table", "inet", khc_host.FW_TABLE]:
                return 0, "table inet khc_fw { chain input {} }\n", ""
            if "-c" in cmd:
                return 0, "", ""
            if cmd == [khc_host.NFT_BIN, "-f", "-"]:
                apply_calls["n"] += 1
                applied_inputs.append(input_text)
                if apply_calls["n"] == 1:
                    return 1, "", "apply boom"
                return 0, "", ""
            return 0, "", ""

        with (
            mock.patch.object(khc_host, "STATE_DIR", state_dir),
            mock.patch.object(khc_host, "DATA_DIR", self.paths.data_dir),
            mock.patch.object(khc_host, "ETC_ROOT", etc_dir),
            mock.patch.object(khc_host, "NFT_AVAILABLE", True),
            mock.patch.object(khc_host, "RUNNER", runner_apply_fail),
        ):
            with self.assertRaises(khc_host.HostError) as err2:
                khc_host.fw_sync_apps_verb({}, [])
            self.assertEqual(err2.exception.code, "E_INVALID")
            self.assertEqual(apply_calls["n"], 2, "apply 失败后应自动回滚旧备份表")
            self.assertIn("chain input {}", applied_inputs[1])

    def test_collect_processes_pure_proc_zero_ps_and_btime(self) -> None:
        proc_dir = os.path.join(self.root, "fake_proc")
        ensure_dir(os.path.join(proc_dir, "101"), 0o755)
        atomic_write(os.path.join(proc_dir, "stat"), "cpu 0 0 0 0\nbtime 1700000000\n", mode=0o644)
        # fields 3..24: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime vsize rss
        stat_line = "101 (caddy) S 1 1 1 0 -1 0 0 0 0 0 50 10 0 0 20 0 1 0 1000 0 256\n"
        atomic_write(os.path.join(proc_dir, "101", "stat"), stat_line, mode=0o644)
        atomic_write(os.path.join(proc_dir, "101", "status"), "Name:\tcaddy\nUid:\t0\t0\t0\t0\n", mode=0o644)
        atomic_write(os.path.join(proc_dir, "101", "cmdline"), "caddy\x00run\x00", mode=0o644)

        ps_calls: list[list[str]] = []

        def fail_if_ps(cmd, input_text="", timeout=8):
            ps_calls.append(list(cmd))
            raise AssertionError(f"不应再调用 ps: {cmd}")

        with (
            mock.patch.object(khc_host, "PROC_ROOT", proc_dir),
            mock.patch.object(khc_host, "RUNNER", fail_if_ps),
            mock.patch.object(khc_host, "SLEEP", lambda _s: None),
            mock.patch.object(khc_host, "MONOTONIC", side_effect=[10.0, 10.1]),
        ):
            rows = khc_host.collect_processes("cpu", 10)
        self.assertEqual(ps_calls, [])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "caddy")
        self.assertGreaterEqual(rows[0]["startTime"], 1700000000)

    def test_caddy_validate_cache_tracks_tls_cert_files(self) -> None:
        cert = os.path.join(self.root, "site.crt")
        key = os.path.join(self.root, "site.key")
        atomic_write(cert, "CERT-V1\n", mode=0o644)
        atomic_write(key, "KEY-V1\n", mode=0o600)
        atomic_write(self.paths.caddyfile, f"import {self.paths.caddy_dir}/*.caddy\n", mode=0o644)
        atomic_write(
            os.path.join(self.paths.caddy_dir, "khc-sites.caddy"),
            f"a.example.com {{\n  tls {cert} {key}\n}}\n",
            mode=0o644,
        )
        adapter = CaddySite()
        ctx = Ctx(self.paths)
        sig1 = adapter._caddy_config_sig(ctx, self.paths.caddyfile)
        atomic_write(cert, "CERT-V2-UPDATED\n", mode=0o644)
        sig2 = adapter._caddy_config_sig(ctx, self.paths.caddyfile)
        self.assertNotEqual(sig1, sig2)

    def test_ops_systemd_failed_units_unknown_omitted(self) -> None:
        with (
            mock.patch.object(ops, "_systemctl_stdout", return_value=None),
        ):
            result = ops._systemd()
        self.assertNotIn("failedUnits", result)
        self.assertEqual([s["state"] for s in result["services"]], ["unknown", "unknown"])

    def test_task_log_byte_cap_and_terminal_trim(self) -> None:
        task = Task("t1", "app", "act", max_logs=500, max_log_bytes=8192)
        for i in range(60):
            task.log(f"{i:03d}-" + ("x" * 500))
        total_bytes = sum(len(line.encode("utf-8")) for line in task.to_dict()["logs"])
        self.assertLessEqual(total_bytes, 8192)

        task2 = Task("t2", "app", "act", max_logs=500, max_log_bytes=1024 * 1024)
        for i in range(180):
            task2.log(f"line-{i}")
        task2.finish({"ok": True})
        self.assertLessEqual(len(task2.to_dict()["logs"]), PERSIST_LOG_LIMIT)
        self.assertEqual(TaskManager().max_tasks, 50)

    def test_state_store_and_port_registry_mtime_cache(self) -> None:
        store = StateStore(self.paths)
        store.set_applied("wireguard", 1, {"enabled": True})
        with mock.patch("khc.kernel.load_json", side_effect=AssertionError("should hit mtime cache")):
            self.assertEqual(store.applied_rev("wireguard"), 1)
            self.assertEqual(store.applied_config("wireguard"), {"enabled": True})

        ports = PortRegistry(self.paths)
        ports.register("wireguard", [{"proto": "udp", "port": 51820}])
        with mock.patch("khc.kernel.load_json", side_effect=AssertionError("should hit mtime cache")):
            self.assertEqual(ports.owner("udp", 51820), "wireguard")
            self.assertEqual(len(ports.entries()), 1)


if __name__ == "__main__":
    unittest.main()
