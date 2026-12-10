"""P1：受控系统包安装（agent/khc/pkg.py）。"""

from __future__ import annotations

import time
import unittest
from unittest import mock

from khc.adapters import Ctx, RunResult
from khc.pkg import ALLOWED_PACKAGES, PACKAGE_BINARIES, ensure_packages, remove_packages
from khc.util import CommandFailed, ValidationFailed

from .support import make_paths

#: 期望的 systemd-run 前缀（测试独立声明，不走实现常量，便于校验最终 argv 形态）。
EXPECTED_PREFIX = ["systemd-run", "--quiet", "--collect", "--wait", "--pipe"]
MANAGERS = ("apt-get", "dnf", "yum", "apk")


def unwrap(argv: list[str]) -> list[str]:
    """剥掉 systemd-run 前缀，取出真正交给包管理器的 argv。"""

    if argv[: len(EXPECTED_PREFIX)] != EXPECTED_PREFIX:
        return list(argv)
    index = len(EXPECTED_PREFIX)
    while index < len(argv) and argv[index].startswith("-"):
        index += 1
    return list(argv[index:])


class PkgRunner:
    """模拟包管理器，记录 ctx.run 收到的完整 argv（含 systemd-run 前缀）。

    - ``manager``：``<manager> --version`` 探测成功的管理器；None 表示全部失败。
    - ``present``：初始视为已装的二进制名；安装成功后补齐对应包名。
    - ``fail_install`` / ``fail_remove`` / ``update_rc``：写命令的返回码。
    """

    def __init__(
        self,
        *,
        manager="apt-get",
        present=(),
        fail_install=False,
        fail_remove=False,
        update_rc=0,
        install_stdout="",
        install_stderr="",
        timeout_install=False,
    ) -> None:
        self.manager = manager
        self.present = set(present)
        self.fail_install = fail_install
        self.fail_remove = fail_remove
        self.update_rc = update_rc
        self.install_stdout = install_stdout
        self.install_stderr = install_stderr
        self.timeout_install = timeout_install
        self.calls: list[list[str]] = []
        self.timeouts: list = []
        self.envs: list = []
        self.installs: list[str] = []

    def __call__(self, cmd, *, timeout=None, input=None, env=None, cwd=None):
        argv = [str(part) for part in cmd]
        self.calls.append(argv)
        self.timeouts.append(timeout)
        self.envs.append(env)
        inner = unwrap(argv)
        head = inner[0] if inner else ""
        sub = inner[1] if len(inner) > 1 else ""
        if sub == "--version":
            if head in MANAGERS:
                return RunResult(cmd=argv, rc=0 if head == self.manager else 127)
            return RunResult(cmd=argv, rc=0 if head in self.present else 127)
        if head == "apt-get" and sub == "update":
            return RunResult(cmd=argv, rc=self.update_rc)
        if sub in ("install", "add"):
            package = inner[-1]
            self.installs.append(package)
            if self.timeout_install:
                return RunResult(cmd=argv, rc=124, stdout="", stderr="command timed out")
            if not self.fail_install:
                self.present.update(PACKAGE_BINARIES.get(package, (package,)))
            return RunResult(
                cmd=argv,
                rc=1 if self.fail_install else 0,
                stdout=self.install_stdout,
                stderr=self.install_stderr,
            )
        if sub in ("remove", "del"):
            package = inner[-1]
            if not self.fail_remove:
                for binary in PACKAGE_BINARIES.get(package, (package,)):
                    self.present.discard(binary)
            return RunResult(cmd=argv, rc=1 if self.fail_remove else 0)
        return RunResult(cmd=argv, rc=127, stderr="not found")

    def systemd_calls(self) -> list[list[str]]:
        return [call for call in self.calls if call and call[0] == "systemd-run"]

    def inner_calls(self) -> list[list[str]]:
        return [unwrap(call) for call in self.calls]


def ctx_with(runner, *, profile: str = "system"):
    paths = make_paths(profile=profile)
    return Ctx(paths, command_runner=runner)


class PkgTests(unittest.TestCase):
    def test_rejects_package_outside_whitelist(self):
        runner = PkgRunner()
        ctx = ctx_with(runner)
        with self.assertRaises(ValidationFailed):
            ensure_packages(ctx, ["nginx"])
        self.assertEqual(runner.calls, [])

    def test_rejects_user_profile(self):
        runner = PkgRunner()
        ctx = ctx_with(runner, profile="user")
        with self.assertRaises(CommandFailed) as raised:
            ensure_packages(ctx, ["caddy"])
        self.assertEqual(raised.exception.code, "pkg_root_required")
        self.assertEqual(runner.calls, [])
        self.assertEqual(runner.systemd_calls(), [])

    def test_allowed_packages_are_fixed(self):
        self.assertEqual(ALLOWED_PACKAGES, ("caddy", "wireguard-tools", "socat", "nftables", "iptables"))

    def test_installs_with_detected_manager(self):
        runner = PkgRunner(manager="dnf")
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = ensure_packages(ctx, ["caddy"])
        self.assertEqual(result, {"caddy": "dnf"})
        self.assertEqual(runner.installs, ["caddy"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["dnf", "install"]]
        self.assertEqual(len(installs), 1)
        self.assertEqual(unwrap(installs[0]), ["dnf", "install", "-y", "caddy"])

    def test_install_calls_systemd_run_with_headless_flags_and_setenv(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy"])
        install = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        self.assertEqual(len(install), 1)
        # 无 tty 可用：--wait --pipe --collect，不用 --pty。
        self.assertEqual(install[0][: len(EXPECTED_PREFIX)], EXPECTED_PREFIX)
        self.assertEqual(
            unwrap(install[0]),
            ["apt-get", "install", "-y", "--no-install-recommends", "caddy"],
        )
        self.assertIn("--property=RuntimeMaxSec=300", install[0])
        self.assertTrue(any(part.startswith("--unit=khc-pkg-") for part in install[0]))
        self.assertNotIn("--pty", install[0])
        # APT_ENV 只经 --setenv 传入临时 unit，不再借 ctx.run(env=...) 透传。
        setenvs = [part for part in install[0] if part.startswith("--setenv")]
        self.assertEqual(setenvs, ["--setenv=DEBIAN_FRONTEND=noninteractive"])
        self.assertTrue(all(item is None for item in runner.envs))

    def test_no_shell_concatenation_and_whitelist_only_packages(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy"])
        for call in runner.systemd_calls():
            self.assertIsInstance(call, list)
            # 没有 sh -c / bash -c，也没有把整条命令拼成一个字符串。
            self.assertNotIn("sh", call)
            self.assertNotIn("bash", call)
            self.assertNotIn("-c", call)
            for part in call:
                for meta in (";", "&&", "||", "|", "`", "$(", "\n"):
                    self.assertNotIn(meta, part)
                self.assertNotIn(" ", part)
            inner = unwrap(call)
            if inner[0] == "apt-get" and inner[1] == "install":
                self.assertEqual(inner[-1], "caddy")
                self.assertIn(inner[-1], ALLOWED_PACKAGES)

    def test_probes_and_detect_are_not_escaped(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy"])
        # 只读探测（manager --version / binary --version）不进 systemd-run。
        probes = [call for call in runner.calls if len(call) == 2 and call[1] == "--version"]
        self.assertTrue(probes)
        self.assertTrue(all(call[0] != "systemd-run" for call in probes))
        self.assertNotIn("systemd-run", [call[0] for call in probes])
        # 被包装的只可能是 update / install / remove(del) 三类写命令。
        for call in runner.systemd_calls():
            self.assertIn(unwrap(call)[1], ("update", "install", "add", "remove", "del"))

    def test_each_missing_package_gets_its_own_unit(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy", "socat"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        self.assertEqual([call[-1] for call in installs], ["caddy", "socat"])

    def test_systemd_run_uses_unique_unit_and_runtime_max(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy", "socat"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        units = [part.split("=", 1)[1] for call in installs for part in call if part.startswith("--unit=")]
        self.assertEqual(len(units), 2)
        self.assertEqual(len(set(units)), 2)
        for call in installs:
            self.assertIn("--property=RuntimeMaxSec=300", call)

    def test_client_timeout_stops_leftover_unit(self):
        runner = PkgRunner(timeout_install=True)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                ensure_packages(ctx, ["socat"])
        self.assertEqual(raised.exception.code, "pkg_install_failed")
        stops = [call for call in runner.calls if call[:2] == ["systemctl", "stop"]]
        self.assertEqual(len(stops), 1)
        self.assertTrue(stops[0][2].startswith("khc-pkg-"))

    def test_apt_update_also_runs_outside_sandbox(self):
        runner = PkgRunner()
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            ensure_packages(ctx, ["caddy"])
        updates = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "update"]]
        self.assertEqual(len(updates), 1)
        self.assertEqual(unwrap(updates[0]), ["apt-get", "update", "-q"])
        self.assertIn("--property=RuntimeMaxSec=180", updates[0])

    def test_systemd_run_only_for_packages_needing_install(self):
        runner = PkgRunner(present={"caddy"})
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = ensure_packages(ctx, ["caddy", "socat"])
        self.assertEqual(result, {"caddy": "apt-get", "socat": "apt-get"})
        self.assertEqual(runner.installs, ["socat"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        self.assertEqual(len(installs), 1)
        self.assertEqual(installs[0][-1], "socat")

    def test_already_installed_skips_systemd_run_and_network(self):
        runner = PkgRunner(present={"caddy", "wg", "wg-quick", "socat", "nft", "iptables"})
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = ensure_packages(ctx, list(ALLOWED_PACKAGES))
        self.assertEqual(result, {package: "already" for package in ALLOWED_PACKAGES})
        self.assertEqual(runner.systemd_calls(), [])
        self.assertEqual(runner.installs, [])
        self.assertFalse(any(inner[:2] == ["apt-get", "update"] for inner in runner.inner_calls()))

    def test_nftables_installs_outside_sandbox_and_checks_binary(self):
        runner = PkgRunner(present=set())
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = ensure_packages(ctx, ["nftables"])
        self.assertEqual(result, {"nftables": "apt-get"})
        self.assertEqual(runner.installs, ["nftables"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        self.assertEqual(len(installs), 1)
        self.assertEqual(installs[0][-1], "nftables")

    def test_iptables_installs_outside_sandbox_and_checks_binary(self):
        runner = PkgRunner(present=set())
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = ensure_packages(ctx, ["iptables"])
        self.assertEqual(result, {"iptables": "apt-get"})
        self.assertEqual(runner.installs, ["iptables"])
        installs = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "install"]]
        self.assertEqual(len(installs), 1)
        self.assertEqual(installs[0][-1], "iptables")

    def test_failed_install_raises_pkg_install_failed_and_rolls_back(self):
        runner = PkgRunner(fail_install=True, install_stderr="boom")
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                ensure_packages(ctx, ["socat"])
        self.assertEqual(raised.exception.code, "pkg_install_failed")
        self.assertEqual(raised.exception.details["package"], "socat")
        self.assertEqual(raised.exception.details["manager"], "apt-get")
        self.assertEqual(raised.exception.details["stderr"], "boom")
        # 回滚卸载也必须跳出沙箱，否则同样写不了 /usr。
        removes = [call for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "remove"]]
        self.assertEqual(len(removes), 1)
        self.assertEqual(unwrap(removes[0]), ["apt-get", "remove", "--purge", "-y", "socat"])
        self.assertIn("--property=RuntimeMaxSec=300", removes[0])

    def test_rollback_failure_does_not_mask_original_error(self):
        runner = PkgRunner(fail_install=True, fail_remove=True)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                ensure_packages(ctx, ["socat"])
        self.assertEqual(raised.exception.code, "pkg_install_failed")
        self.assertEqual(len([c for c in runner.systemd_calls() if unwrap(c)[:2] == ["apt-get", "remove"]]), 1)

    def test_command_output_is_tailed_into_details(self):
        long_stderr = "E" * 5000
        runner = PkgRunner(fail_install=True, install_stdout="O" * 5000, install_stderr=long_stderr)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                ensure_packages(ctx, ["socat"])
        details = raised.exception.details
        self.assertTrue(details["stdout"].startswith("..."))
        self.assertTrue(details["stderr"].startswith("..."))
        self.assertLessEqual(len(details["stdout"]), 2003)
        self.assertLessEqual(len(details["stderr"]), 2003)

    def test_missing_manager_still_reports_pkg_manager_missing(self):
        runner = PkgRunner(manager=None)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                ensure_packages(ctx, ["caddy"])
        self.assertEqual(raised.exception.code, "pkg_manager_missing")
        self.assertEqual(runner.systemd_calls(), [])

    def test_systemd_run_ignores_sync_deadline_when_installing_packages(self):
        runner = PkgRunner(present=set())
        paths = make_paths(profile="system")
        # 模拟同步 apply 传入的短 deadline：若 _run_systemd 不脱离 deadline，
        # 下游 Ctx.run() 会把 180s/300s 截断甚至直接抛 sync_deadline_exceeded。
        ctx = Ctx(paths, command_runner=runner, deadline=time.monotonic() + 0.5)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            result = ensure_packages(ctx, ["iptables"])
        self.assertEqual(result, {"iptables": "apt-get"})
        self.assertEqual(runner.installs, ["iptables"])
        systemd_timeouts = [
            timeout for call, timeout in zip(runner.calls, runner.timeouts) if call and call[0] == "systemd-run"
        ]
        self.assertEqual(systemd_timeouts, [190.0, 310.0])
        self.assertIsNotNone(ctx.deadline)

    def test_remove_packages_rejects_non_removable_whitelist(self):
        runner = PkgRunner(present={"caddy", "nft", "iptables"})
        ctx = ctx_with(runner)
        for pkg in ("caddy", "nftables", "iptables", "nginx"):
            with self.assertRaises(ValidationFailed):
                remove_packages(ctx, [pkg])
        self.assertEqual(runner.calls, [])

    def test_remove_packages_uses_apt_remove_without_purge_and_verifies_removal(self):
        runner = PkgRunner(present={"wg", "wg-quick", "socat"})
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = remove_packages(ctx, ["wireguard-tools", "socat"])
        self.assertEqual(result, {"wireguard-tools": "apt-get", "socat": "apt-get"})
        removes = [unwrap(call) for call in runner.systemd_calls() if unwrap(call)[:2] == ["apt-get", "remove"]]
        self.assertEqual(
            removes,
            [
                ["apt-get", "remove", "-y", "wireguard-tools"],
                ["apt-get", "remove", "-y", "socat"],
            ],
        )

    def test_remove_packages_absent_is_idempotent_noop(self):
        runner = PkgRunner(present=set())
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = remove_packages(ctx, ["wireguard-tools", "socat"])
        self.assertEqual(result, {"wireguard-tools": "absent", "socat": "absent"})
        self.assertEqual(runner.systemd_calls(), [])

    def test_remove_packages_failure_raises_pkg_remove_failed(self):
        runner = PkgRunner(present={"socat"}, fail_remove=True)
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                remove_packages(ctx, ["socat"])
        self.assertEqual(raised.exception.code, "pkg_remove_failed")

    def test_remove_packages_apt_blocks_reverse_deps(self):
        # P2-16：apt-get -s remove 发现会连带删除其他包时必须拒绝，不执行真实 remove
        class ReverseDepRunner(PkgRunner):
            def __call__(self, cmd, *, input=None, timeout=None, env=None, cwd=None):
                argv = [str(part) for part in cmd]
                if argv == ["apt-get", "-s", "remove", "socat"]:
                    self.calls.append(argv)
                    self.timeouts.append(timeout)
                    self.envs.append(env)
                    return RunResult(
                        cmd=argv,
                        rc=0,
                        stdout="Remv socat [1.7.4]\nRemv acme-standalone [1.0]\n",
                    )
                return super().__call__(cmd, input=input, timeout=timeout, env=env, cwd=cwd)

        runner = ReverseDepRunner(present={"socat"})
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            with self.assertRaises(CommandFailed) as raised:
                remove_packages(ctx, ["socat"])
        self.assertEqual(raised.exception.code, "pkg_reverse_deps")
        self.assertEqual(raised.exception.details["extraRemovals"], ["acme-standalone"])
        self.assertEqual(runner.systemd_calls(), [])

    def test_remove_packages_dnf_uses_noautoremove(self):
        runner = PkgRunner(manager="dnf", present={"socat"})
        with mock.patch("khc.pkg.shutil.which", return_value=None):
            ctx = ctx_with(runner)
            result = remove_packages(ctx, ["socat"])
        self.assertEqual(result, {"socat": "dnf"})
        removes = [unwrap(call) for call in runner.systemd_calls() if unwrap(call)[:2] == ["dnf", "remove"]]
        self.assertEqual(removes, [["dnf", "remove", "-y", "--noautoremove", "socat"]])


if __name__ == "__main__":
    unittest.main()
