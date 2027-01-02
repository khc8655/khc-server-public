"""host-ops 适配器 + khc-host 脚本单测。

覆盖：schema/render（known_hosts）、install/uninstall、hub_pubkey/probe/onboard/call 四个动作、
固定 SSH 参数（不可注入）、错误码映射、输出上限，以及脚本侧 verbs/护栏/keys 标记块/防火墙
锁定-冲突-回滚（fake ctx.run、fixture /proc、假 nft/systemd-run/ssh，不联网、不需要 root）。
"""

from __future__ import annotations

import base64
import errno
import gzip
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

from khc.adapters import Ctx, File, RunResult, validate_config
from khc.util import (
    BadRequest,
    Busy,
    CommandFailed,
    ValidationFailed,
    atomic_write,
    file_mode,
    read_text,
)

from .support import (
    ADAPTERS_DIR,
    TEST_TOKEN,
    FakeRunner,
    HttpHarness,
    join_kernel_tasks,
    make_kernel,
    make_paths,
    wait_task,
)

# ---------------------------------------------------------------------------
# 模块加载：adapters/host_ops.py 与 adapters/host_ops/khc_host.py
# （同名 package 会遮蔽同名 module，测试里按文件路径显式加载）
# ---------------------------------------------------------------------------


def _load_module(name: str, path: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None, path
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


ADAPTER_MODULE = _load_module("khc_test_host_ops_adapter", os.path.join(ADAPTERS_DIR, "host_ops.py"))
HostOps = ADAPTER_MODULE.HostOps
HOST_SCRIPT = ADAPTER_MODULE._khc_host_module()  # 与适配器共享同一脚本模块实例
PEER_SAFE_WRITE_VERBS = ADAPTER_MODULE.PEER_SAFE_WRITE_VERBS

SCRIPT_GLOBAL_NAMES = (
    "PROC_ROOT",
    "ETC_ROOT",
    "STATE_DIR",
    "SYSTEMD_UNIT_DIR",
    "CRON_DIR",
    "SCRIPT_PATH",
    "DATA_DIR",
    "PKG_BIN_DIR",
    "VENDOR_ROOT",
    "VENDOR_OWNER_UID",
    "KEYRING_DIR",
    "APT_SOURCES_DIR",
    "FETCH_BYTES",
    "NFT_BIN",
    "NFT_AVAILABLE",
    "SYS_MODULE_NFT",
    "MODULES_ROOT",
    "RUNNER",
    "SLEEP",
    "MONOTONIC",
    "USER_HOME_MAP",
    "FW_ROLLBACK_SECONDS",
    "MAX_OUTPUT_BYTES",
    "MAX_INPUT_BYTES",
    "ROOT_OVERRIDE",
    "CLEANUP_ROOT",
    "SWAPFILE_PATH",
    "FSTAB_PATH",
    "SYSCTL_D_DIR",
    "JOURNALD_CONF_D_DIR",
    "APT_CACHE_DIR",
    "APT_AVAILABLE",
    "TUNE_USE_SYSTEMD_RUN",
    "DISK_FREE_OVERRIDE",
    "UPGRADE_PUBKEY_B64",
    "UPGRADE_TARGET_PATH",
    "UPGRADE_SELF_TEST_RUNNER",
    "MIN_UPGRADE_FREE_BYTES",
    "MAX_UPGRADE_INPUT_BYTES",
    "PASSWD_PATH",
    "SSHD_CONFIG_PATH",
    "SSHD_CONFIG_D_DIR",
)

SCRIPT_DEFAULTS = {name: getattr(HOST_SCRIPT, name) for name in SCRIPT_GLOBAL_NAMES}


# ---------------------------------------------------------------------------
# fixture 工具
# ---------------------------------------------------------------------------


def make_pubkey(seed: str, comment: str = "") -> str:
    blob = base64.b64encode(hashlib.sha256(seed.encode("utf-8")).digest()).decode("ascii")
    return f"ssh-ed25519 {blob}" + (f" {comment}" if comment else "")


PUB_A = make_pubkey("alpha", "host-a")
PUB_B = make_pubkey("beta", "host-b")
PUB_HUB = make_pubkey("hub", "khc-hub-testhub")


def fingerprint_of(public_key: str) -> str:
    return HOST_SCRIPT.fingerprint(public_key)


def _write(path: str, text: str, mode: int = 0o644) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(path, mode)


def write_proc(
    proc_root: str,
    pid: int,
    *,
    comm: str = "proc",
    ppid: int = 1,
    start_time: int = 1000,
    utime: int = 0,
    stime: int = 0,
    rss_pages: int = 0,
    uid: int = 0,
    cmdline: str | None = None,
    state: str = "S",
) -> None:
    """写一个 /proc/<pid> fixture（stat 字段位置与真实 /proc 一致）。"""

    directory = os.path.join(proc_root, str(pid))
    os.makedirs(directory, exist_ok=True)
    values = ["0"] * 49  # 覆盖 stat 第 3..51 字段
    values[0] = state  # field 3
    values[1] = str(ppid)  # field 4
    values[11] = str(utime)  # field 14
    values[12] = str(stime)  # field 15
    values[19] = str(start_time)  # field 22
    values[21] = str(rss_pages)  # field 24
    _write(os.path.join(directory, "stat"), f"{pid} ({comm}) " + " ".join(values) + "\n")
    _write(
        os.path.join(directory, "status"),
        f"Name:\t{comm}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n",
    )
    raw = (cmdline if cmdline is not None else comm).replace(" ", "\x00").encode("utf-8")
    with open(os.path.join(directory, "cmdline"), "wb") as handle:
        handle.write(raw + b"\x00")


def remove_proc(proc_root: str, pid: int) -> None:
    import shutil

    shutil.rmtree(os.path.join(proc_root, str(pid)), ignore_errors=True)


def write_uptime(proc_root: str, seconds: float = 1000.0) -> None:
    _write(os.path.join(proc_root, "uptime"), f"{seconds:.2f} 0.00\n")


def bump_proc_cpu(proc_root: str, pid: int, extra_ticks: int) -> None:
    """在两次采样之间增加 /proc/<pid>/stat 的 utime（fixture 专用）。"""

    path = os.path.join(proc_root, str(pid), "stat")
    with open(path, "r", encoding="utf-8") as handle:
        text = handle.read()
    close = text.rfind(")")
    rest = text[close + 2 :].split()
    rest[11] = str(int(rest[11]) + extra_ticks)  # field 14 = utime
    _write(path, text[: close + 2] + " ".join(rest))


class HostRunner:
    """可注入的命令执行器：按 ``basename`` / ``basename sub`` 分发。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.handlers: dict[str, object] = {}

    def on(self, key: str, handler) -> None:
        self.handlers[key] = handler

    def __call__(self, argv, input_text=None, timeout=None):
        argv = [str(part) for part in argv]
        self.calls.append({"argv": argv, "input": input_text, "timeout": timeout})
        base = os.path.basename(argv[0])
        sub = argv[1] if len(argv) > 1 else ""
        for key in (f"{base} {sub}", base):
            handler = self.handlers.get(key)
            if handler is not None:
                return handler(argv, input_text)
        return 0, "", ""

    def commands(self, base: str) -> list[list[str]]:
        return [call["argv"] for call in self.calls if os.path.basename(call["argv"][0]) == base]

    def inputs(self) -> list[str | None]:
        return [call["input"] for call in self.calls]


class ScriptTestBase(unittest.TestCase):
    """脚本测试基座：临时 /proc、/etc、状态目录、可注入 runner。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-hostops-script-")
        self.tmp = self._tmp.name
        self.proc_root = os.path.join(self.tmp, "proc")
        self.etc_root = os.path.join(self.tmp, "etc")
        self.state_dir = os.path.join(self.etc_root, "khc-host")
        self.unit_dir = os.path.join(self.tmp, "units")
        self.data_dir = os.path.join(self.tmp, "data")
        for directory in (self.proc_root, self.etc_root, self.state_dir, self.unit_dir, self.data_dir):
            os.makedirs(directory, exist_ok=True)
        self.runner = HostRunner()
        self._saved = {name: SCRIPT_DEFAULTS[name] for name in SCRIPT_GLOBAL_NAMES}
        HOST_SCRIPT.PROC_ROOT = self.proc_root
        HOST_SCRIPT.ETC_ROOT = self.etc_root
        HOST_SCRIPT.STATE_DIR = self.state_dir
        HOST_SCRIPT.DATA_DIR = self.data_dir
        HOST_SCRIPT.SYS_MODULE_NFT = os.path.join(self.tmp, "sys-missing-nf-tables")
        HOST_SCRIPT.MODULES_ROOT = os.path.join(self.tmp, "lib-modules")
        HOST_SCRIPT.SYSTEMD_UNIT_DIR = self.unit_dir
        HOST_SCRIPT.RUNNER = self.runner
        HOST_SCRIPT.SLEEP = lambda _seconds: None  # CPU 两次采样不真的等待
        HOST_SCRIPT.USER_HOME_MAP = {}
        HOST_SCRIPT.NFT_AVAILABLE = True
        HOST_SCRIPT.ROOT_OVERRIDE = True  # 模拟 khcops 经 sudo 得到的 root
        HOST_SCRIPT.MAX_OUTPUT_BYTES = 1024 * 1024
        HOST_SCRIPT.SWAPFILE_PATH = os.path.join(self.tmp, "swapfile")
        HOST_SCRIPT.APT_CACHE_DIR = os.path.join(self.tmp, "apt-archives")
        HOST_SCRIPT.DISK_FREE_OVERRIDE = 20 * 1024 ** 3
        HOST_SCRIPT.TUNE_USE_SYSTEMD_RUN = False
        os.makedirs(HOST_SCRIPT.APT_CACHE_DIR, exist_ok=True)
        write_uptime(self.proc_root)

    def tearDown(self) -> None:
        for name in SCRIPT_GLOBAL_NAMES:
            setattr(HOST_SCRIPT, name, self._saved[name])
        self._tmp.cleanup()

    # -- helpers ------------------------------------------------------------
    def add_user(self, user: str, home: str | None = None, *, create: bool = True) -> str:
        home = home or os.path.join(self.tmp, "home", user)
        if create:
            os.makedirs(home, exist_ok=True)
        HOST_SCRIPT.USER_HOME_MAP[user] = home
        return home

    def auth_keys_path(self, user: str) -> str:
        return os.path.join(HOST_SCRIPT.USER_HOME_MAP[user], ".ssh", "authorized_keys")

    def write_auth_keys(self, user: str, text: str, mode: int = 0o600) -> str:
        path = self.auth_keys_path(user)
        _write(path, text, mode)
        return path

    def write_script_config(self, **values) -> None:
        _write(os.path.join(self.state_dir, "config.json"), json.dumps(values), 0o600)

    def write_sshd_config(self, text: str) -> None:
        _write(os.path.join(self.etc_root, "ssh", "sshd_config"), text)

    def write_wg_conf(self, name: str, text: str) -> None:
        _write(os.path.join(self.etc_root, "wireguard", name), text)

    def run_verb(self, verb: str, params: dict | None = None) -> dict:
        return HOST_SCRIPT.main([verb], json.dumps(params) if params is not None else "")


# ===========================================================================
# 脚本：协议 / version / status
# ===========================================================================


class ScriptProtocolTests(ScriptTestBase):
    def test_version_verb(self) -> None:
        result = self.run_verb("version")
        self.assertTrue(result["ok"])
        self.assertEqual(result["v"], HOST_SCRIPT.SCRIPT_VERSION)
        data = result["data"]
        self.assertEqual(data["scriptVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(data["version"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertIn("python", data)
        self.assertIsInstance(data["root"], bool)
        self.assertIn("nft", data)
        self.assertEqual(data["verbs"], list(HOST_SCRIPT.PUBLIC_VERBS))

    def test_verb_from_ssh_original_command(self) -> None:
        result = HOST_SCRIPT.main([], "", env={"SSH_ORIGINAL_COMMAND": "version"})
        self.assertTrue(result["ok"])
        result = HOST_SCRIPT.main([], "", env={})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

    def test_extra_arguments_rejected(self) -> None:
        result = HOST_SCRIPT.main(["version", "--x"], "")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

    def test_unknown_verb(self) -> None:
        result = self.run_verb("nope")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_UNKNOWN_VERB")

    def test_write_verbs_require_root(self) -> None:
        HOST_SCRIPT.ROOT_OVERRIDE = False
        for verb in (
            "fw.apply",
            "fw.confirm",
            "keys.add",
            "keys.remove",
            "svc.restart",
            "svc.reset-failed",
            "cron.set",
        ):
            result = self.run_verb(verb, {})
            self.assertFalse(result["ok"], verb)
            self.assertEqual(result["error"]["code"], "E_NO_PRIV", verb)
        # 读动词仍可用
        self.assertTrue(self.run_verb("version")["ok"])
        HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertTrue(self.run_verb("version")["data"]["root"])

    def test_reset_failed_verb_present_and_is_write(self) -> None:
        """svc.reset-failed 必须登记为写动词，否则只读请求会抢写锁（#63 的教训）。"""
        self.assertIn("svc.reset-failed", HOST_SCRIPT.WRITE_VERBS)
        self.assertIn("svc.reset-failed", HOST_SCRIPT._VERB_HANDLERS)
        self.assertIn("svc.reset-failed", HOST_SCRIPT.PUBLIC_VERBS)

    def test_reset_failed_rejects_bad_unit_name(self) -> None:
        for bad in ("", "no-suffix", "../etc/passwd", "a;rm -rf /", "demo.timer"):
            result = self.run_verb("svc.reset-failed", {"unit": bad})
            self.assertFalse(result["ok"], bad)
            self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", bad)

    def test_reset_failed_rejects_protected_units(self) -> None:
        """受保护单元与 svc.restart 同一套规则，避免口径分裂。"""
        for unit in ("ssh.service", "sshd.service", "dbus.service"):
            result = self.run_verb("svc.reset-failed", {"unit": unit})
            self.assertFalse(result["ok"], unit)
            self.assertEqual(result["error"]["code"], "E_PROTECTED", unit)

    def test_reset_failed_calls_systemctl_and_reports_state(self) -> None:
        self.runner.on("systemctl reset-failed", lambda argv, _i: (0, "", ""))
        self.runner.on("systemctl is-failed", lambda argv, _i: (0, "inactive\n", ""))
        result = self.run_verb("svc.reset-failed", {"unit": "demo.service"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["data"]["unit"], "demo.service")
        self.assertTrue(result["data"]["reset"])
        self.assertFalse(result["data"]["stillFailed"])
        self.assertIn(["systemctl", "reset-failed", "demo.service"], self.runner.commands("systemctl"))

    def test_reset_failed_reports_still_failed_when_unit_keeps_failing(self) -> None:
        """reset-failed 之后单元立刻又失败时，必须如实回报，不能让页面以为清干净了。"""
        self.runner.on("systemctl reset-failed", lambda argv, _i: (0, "", ""))
        self.runner.on("systemctl is-failed", lambda argv, _i: (0, "failed\n", ""))
        result = self.run_verb("svc.reset-failed", {"unit": "loop.service"})
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["data"]["stillFailed"])

    def test_reset_failed_surfaces_systemctl_error(self) -> None:
        self.runner.on("systemctl reset-failed", lambda argv, _i: (1, "", "Unit x.service not loaded."))
        result = self.run_verb("svc.reset-failed", {"unit": "x.service"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_INVALID")
        self.assertIn("清除失败状态失败", result["error"]["message"])

    def test_invalid_stdin(self) -> None:
        for raw in ("{not-json", "[1,2]", "123"):
            result = HOST_SCRIPT.main(["version"], raw)
            self.assertFalse(result["ok"], raw)
            self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", raw)

    def test_oversized_stdin(self) -> None:
        HOST_SCRIPT.MAX_INPUT_BYTES = 100
        result = self.run_verb("version", {"pad": "x" * 500})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        self.assertIn("上限", result["error"]["message"])

    def test_output_limit_returns_error_envelope(self) -> None:
        HOST_SCRIPT.MAX_OUTPUT_BYTES = 80
        envelope = HOST_SCRIPT.ok({"big": "x" * 500})
        text = HOST_SCRIPT.serialize(envelope)
        self.assertIn("E_BAD_REQUEST", text)
        self.assertIn("输出超过", text)
        self.assertTrue(json.loads(text).get("ok") is False)

    def test_main_cli_writes_one_json_line(self) -> None:
        stdin = io.StringIO("")
        stdout = io.StringIO()
        with mock.patch.object(sys, "stdin", stdin), mock.patch.object(sys, "stdout", stdout):
            code = HOST_SCRIPT.main_cli(["version"])
        self.assertEqual(code, 0)
        lines = [line for line in stdout.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0])
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["v"], HOST_SCRIPT.SCRIPT_VERSION)

    def test_status_uses_ops_payload(self) -> None:
        fake_ops = mock.Mock()
        fake_ops.collect_ops.return_value = {
            "collectedAt": 123,
            "cpu": {"cores": 2},
            "mem": {"total": 1024},
            "disks": [],
            "network": {},
            "services": {},
            "processes": [],
            "rebootRequired": False,
        }
        original = HOST_SCRIPT._ops
        HOST_SCRIPT._ops = fake_ops
        try:
            result = self.run_verb("status")
        finally:
            HOST_SCRIPT._ops = original
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["collectedAt"], 123)
        self.assertEqual(result["data"]["cpu"], {"cores": 2})
        self.assertGreaterEqual(fake_ops.collect_ops.call_count, 1)


# ===========================================================================
# 脚本：processes
# ===========================================================================


class ScriptProcessesTests(ScriptTestBase):
    def test_processes_sorted_and_shaped(self) -> None:
        write_proc(self.proc_root, 4242, comm="worker one", ppid=100, utime=500, stime=500, rss_pages=256, uid=0)
        write_proc(self.proc_root, 4243, comm="idle", ppid=100, utime=1, stime=1, rss_pages=10, uid=1000)
        HOST_SCRIPT.USER_HOME_MAP["root"] = "/root"

        def advance(_seconds):
            bump_proc_cpu(self.proc_root, 4242, 50)
            bump_proc_cpu(self.proc_root, 4243, 1)

        # 分母取自 MONOTONIC 真实差值（U4）：给出与采样窗口一致的经过时间，
        # 否则分母接近 0，采样结果会随机（甚至爆表）。
        span = HOST_SCRIPT.PROCESS_CPU_SAMPLE_INTERVAL
        clock = iter([1000.0, 1000.0 + span])
        with mock.patch.object(HOST_SCRIPT, "SLEEP", side_effect=advance):
            with mock.patch.object(HOST_SCRIPT, "MONOTONIC", side_effect=lambda: next(clock)):
                result = self.run_verb("processes", {"sort": "cpu", "limit": 10})
        self.assertTrue(result["ok"])
        rows = result["data"]["processes"]
        self.assertEqual([row["pid"] for row in rows], [4242, 4243])
        first = rows[0]
        for key in ("pid", "ppid", "name", "user", "startTime", "cpu", "mem", "cmdline"):
            self.assertIn(key, first)
        self.assertEqual(first["name"], "worker one")
        self.assertEqual(first["startTime"], 1000)
        self.assertEqual(rows[1]["startTime"], 1000)
        self.assertGreater(first["cpu"], rows[1]["cpu"])

    def test_processes_cpu_two_sample_delta(self) -> None:
        """CPU% = 采样窗口内 (utime+stime) 差值；mock SLEEP 不真的等。"""

        span = HOST_SCRIPT.PROCESS_CPU_SAMPLE_INTERVAL
        full_core_ticks = int(round(HOST_SCRIPT._clock_ticks() * span))
        write_proc(self.proc_root, 6100, comm="yes", utime=100, stime=0, rss_pages=10)

        def advance(seconds):
            self.assertEqual(seconds, span)
            bump_proc_cpu(self.proc_root, 6100, full_core_ticks)

        # 分母取自 MONOTONIC 的真实差值（U4）：测试里给出与 span 一致的经过时间，
        # 否则分母会接近 0，CPU% 会爆表（改之前实测过 2279%）。
        clock = iter([1000.0, 1000.0 + span])
        with mock.patch.object(HOST_SCRIPT, "SLEEP", side_effect=advance) as sleep_mock:
            with mock.patch.object(HOST_SCRIPT, "MONOTONIC", side_effect=lambda: next(clock)):
                result = self.run_verb("processes", {"sort": "cpu", "limit": 10})
        sleep_mock.assert_called_once_with(span)
        self.assertTrue(result["ok"])
        rows = result["data"]["processes"]
        self.assertEqual([row["pid"] for row in rows], [6100])
        self.assertAlmostEqual(rows[0]["cpu"], 100.0, delta=0.5)

    def test_processes_cpu_lifetime_average_is_gone(self) -> None:
        """累计 CPU 时间很大但窗口内没有增量时 CPU% 为 0（不再是生命周期均值）。"""

        write_proc(self.proc_root, 6103, comm="idle-now", utime=100000, stime=100000, rss_pages=10)
        result = self.run_verb("processes", {"sort": "cpu", "limit": 10})
        self.assertTrue(result["ok"])
        row = result["data"]["processes"][0]
        self.assertEqual(row["pid"], 6103)
        self.assertEqual(row["cpu"], 0.0)

    def test_collect_processes_ps_uses_sampled_cpu(self) -> None:
        """生产 ps 路径同样用两次采样的 CPU%，不直接展示 ps 的生命周期均值。"""

        saved = HOST_SCRIPT.PROC_ROOT
        HOST_SCRIPT.PROC_ROOT = "/proc"
        try:
            pid = os.getpid()
            with mock.patch.object(
                HOST_SCRIPT, "_run", return_value=(0, f"{pid} 1 2.0 1024 0 10\n", "")
            ), mock.patch.object(
                HOST_SCRIPT, "_sample_process_cpu", return_value={pid: 99.9}
            ) as sampler, mock.patch.object(
                HOST_SCRIPT, "_read_text", return_value="demo\n"
            ), mock.patch.object(
                HOST_SCRIPT, "_read_cmdline", return_value="demo --flag"
            ):
                rows = HOST_SCRIPT._collect_processes_ps("cpu", 5)
            sampler.assert_called_once_with([pid])
            self.assertEqual([row["pid"] for row in rows], [pid])
            self.assertEqual(rows[0]["cpu"], 99.9)
        finally:
            HOST_SCRIPT.PROC_ROOT = saved

    def test_collect_processes_ps_drops_exited_processes(self) -> None:
        """采集窗口内退出的进程（典型是 ``ps -eo`` 自身）读不到 comm/cmdline，
        不能在进程列表里留下一条 name/cmdline 都为空的幽灵行。"""

        saved = HOST_SCRIPT.PROC_ROOT
        HOST_SCRIPT.PROC_ROOT = "/proc"
        try:
            live = os.getpid()
            ghost = 99999999

            def read_text(path, *_args, **_kwargs):
                return "demo\n" if str(live) in path else ""

            def read_cmdline(pid, *_args, **_kwargs):
                return "demo --flag" if pid == live else ""

            with mock.patch.object(
                HOST_SCRIPT,
                "_run",
                return_value=(0, f"{live} 1 2.0 1024 0 10\n{ghost} 1 0.0 0 0 0\n", ""),
            ), mock.patch.object(
                HOST_SCRIPT, "_sample_process_cpu", return_value={live: 99.9}
            ), mock.patch.object(
                HOST_SCRIPT, "_read_text", side_effect=read_text
            ), mock.patch.object(
                HOST_SCRIPT, "_read_cmdline", side_effect=read_cmdline
            ):
                rows = HOST_SCRIPT._collect_processes_ps("cpu", 5)
            # 已退出的 ghost 行被丢弃，只留下能读到名字/命令行的进程。
            self.assertEqual([row["pid"] for row in rows], [live])
            self.assertEqual(rows[0]["name"], "demo")
            self.assertEqual(rows[0]["cmdline"], "demo --flag")
        finally:
            HOST_SCRIPT.PROC_ROOT = saved

    def test_processes_mem_sort_and_limit(self) -> None:
        write_proc(self.proc_root, 5001, comm="big", rss_pages=1024)
        write_proc(self.proc_root, 5002, comm="small", rss_pages=1)
        result = self.run_verb("processes", {"sort": "mem", "limit": 1})
        self.assertTrue(result["ok"])
        self.assertEqual(len(result["data"]["processes"]), 1)
        self.assertEqual(result["data"]["processes"][0]["pid"], 5001)

    def test_processes_limit_and_sort_validation(self) -> None:
        for params in ({"sort": "bogus"}, {"limit": 0}, {"limit": 201}, {"limit": "10"}, {"sort": 1}):
            result = self.run_verb("processes", params)
            self.assertFalse(result["ok"], params)
            self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", params)

    def test_cmdline_truncated(self) -> None:
        write_proc(self.proc_root, 5100, comm="long", cmdline="x" * 2000)
        result = self.run_verb("processes", {"limit": 10})
        row = [item for item in result["data"]["processes"] if item["pid"] == 5100][0]
        self.assertEqual(len(row["cmdline"]), HOST_SCRIPT.MAX_CMDLINE)

    def test_read_stat_handles_parens_in_comm(self) -> None:
        write_proc(self.proc_root, 5200, comm="weird (name) here", start_time=77)
        stat = HOST_SCRIPT.read_stat(5200)
        self.assertIsNotNone(stat)
        self.assertEqual(stat["name"], "weird (name) here")
        self.assertEqual(stat["startTime"], 77)

    def test_processes_without_proc(self) -> None:
        HOST_SCRIPT.PROC_ROOT = os.path.join(self.tmp, "missing-proc")
        result = self.run_verb("processes")
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["processes"], [])

    def test_parse_ps_rows_sorts_and_shapes(self) -> None:
        stdout = (
            "  100     1  12.5  2048  0  60\n"
            "  101     1   1.0  4096  0  120\n"
            "bad line\n"
        )
        rows = HOST_SCRIPT._parse_ps_rows(stdout, "cpu", 10, 1_000_000.0)
        self.assertEqual([row["pid"] for row in rows], [100, 101])
        self.assertEqual(rows[0]["cpu"], 12.5)
        self.assertEqual(rows[1]["mem"], 4.0)
        self.assertEqual(rows[0]["startTime"], 999_940)
        by_mem = HOST_SCRIPT._parse_ps_rows(stdout, "mem", 1, 1_000_000.0)
        self.assertEqual([row["pid"] for row in by_mem], [101])

    def test_collect_processes_ps_enriches_top_rows(self) -> None:
        saved = HOST_SCRIPT.PROC_ROOT
        HOST_SCRIPT.PROC_ROOT = "/proc"
        try:
            pid = os.getpid()
            with mock.patch.object(
                HOST_SCRIPT, "_run", return_value=(0, f"{pid} 1 2.0 1024 0 10\n", "")
            ), mock.patch.object(
                HOST_SCRIPT, "_read_text", return_value="demo\n"
            ), mock.patch.object(
                HOST_SCRIPT, "_read_cmdline", return_value="demo --flag"
            ):
                rows = HOST_SCRIPT._collect_processes_ps("cpu", 5)
        finally:
            HOST_SCRIPT.PROC_ROOT = saved
        self.assertEqual([row["pid"] for row in rows], [pid])
        self.assertEqual(rows[0]["name"], "demo")
        self.assertEqual(rows[0]["cmdline"], "demo --flag")

    def test_collect_processes_ps_ranks_by_sampled_cpu_before_truncating(self) -> None:
        """#35：ps 的 %cpu 是生命周期均值，先按它截断会把刚起来的满核进程挤出 Top N。"""

        saved = HOST_SCRIPT.PROC_ROOT
        HOST_SCRIPT.PROC_ROOT = "/proc"
        stale, fresh, idle = 7100, 7101, 7102
        stdout = (
            f"{stale} 1 50.0 1024 0 86400\n"
            f"{fresh} 1 0.1 2048 0 5\n"
            f"{idle} 1 0.0 512 0 600\n"
        )
        try:
            with mock.patch.object(
                HOST_SCRIPT, "_run", return_value=(0, stdout, "")
            ) as runner, mock.patch.object(
                HOST_SCRIPT,
                "_sample_process_cpu",
                return_value={stale: 0.4, fresh: 96.0, idle: 0.0},
            ) as sampler, mock.patch.object(
                HOST_SCRIPT, "_read_text", return_value="worker\n"
            ), mock.patch.object(
                HOST_SCRIPT, "_read_cmdline", return_value="worker --job"
            ):
                rows = HOST_SCRIPT._collect_processes_ps("cpu", 1)
        finally:
            HOST_SCRIPT.PROC_ROOT = saved
        ps_argv = runner.call_args[0][0]
        self.assertEqual(ps_argv[:2], ["ps", "-eo"])
        self.assertNotIn("--sort", ps_argv)
        # 采样覆盖全表，不是截断后的 Top N
        self.assertEqual(sampler.call_args[0][0], [stale, fresh, idle])
        self.assertEqual([row["pid"] for row in rows], [fresh])
        self.assertEqual(rows[0]["cpu"], 96.0)

    def test_parse_ps_rows_limit_none_keeps_full_table(self) -> None:
        """#35：limit=None 是全表（供采样用），limit=N 才截断。"""

        stdout = "".join(f"{pid} 1 {pid - 1000}.0 1024 0 60\n" for pid in range(1000, 1020))
        full = HOST_SCRIPT._parse_ps_rows(stdout, "cpu", None, 1_000_000.0)
        self.assertEqual(len(full), 20)
        self.assertEqual([row["pid"] for row in full[:2]], [1019, 1018])
        self.assertEqual(len(HOST_SCRIPT._parse_ps_rows(stdout, "cpu", 3, 1_000_000.0)), 3)


# ===========================================================================
# 脚本：authorized_keys（keys.*）
# ===========================================================================


class ScriptKeysTests(ScriptTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.home = self.add_user("khcops")
        self.write_script_config(hubWgIp="10.8.0.1", hubId="hub1", hubKeyFingerprint=fingerprint_of(PUB_HUB))

    def test_keys_default_user_comes_from_script_config(self) -> None:
        self.write_script_config(hubWgIp="10.8.0.1", hubId="hub1", user="khcops")
        self.add_user("khcops")
        self.write_auth_keys("khcops", f"{PUB_A} only\n")
        result = self.run_verb("keys.list", {})
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["user"], "khcops")
        self.assertEqual(result["data"]["totalCount"], 1)
        self.assertIn("keys", result["data"])

    def test_list_missing_file(self) -> None:
        result = self.run_verb("keys.list", {"user": "khcops"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["entries"], [])
        self.assertFalse(result["data"]["exists"])

    def test_list_managed_and_manual_entries(self) -> None:
        managed_line = f"{PUB_A} managed-one"
        manual_line = f"{PUB_B} manual"
        hub_line = f'restrict,command="sudo -n /usr/local/sbin/khc-host" {PUB_HUB}'
        self.write_auth_keys(
            "khcops",
            f"{manual_line}\n{HOST_SCRIPT.MARK_BEGIN}\n{managed_line}\n{hub_line}\n{HOST_SCRIPT.MARK_END}\n",
        )
        result = self.run_verb("keys.list", {"user": "khcops"})
        self.assertTrue(result["ok"])
        entries = result["data"]["entries"]
        self.assertEqual(result["data"]["totalCount"], 3)
        self.assertEqual(result["data"]["managedCount"], 2)
        by_fp = {item["fingerprint"]: item for item in entries}
        self.assertFalse(by_fp[fingerprint_of(PUB_B)]["managed"])
        self.assertTrue(by_fp[fingerprint_of(PUB_A)]["managed"])
        hub_entry = by_fp[fingerprint_of(PUB_HUB)]
        self.assertTrue(hub_entry["locked"])
        self.assertTrue(hub_entry["hubKey"])
        self.assertFalse(hub_entry["removable"])
        self.assertNotIn("blob", hub_entry)
        # UI normalizeKeys 读取 data.keys（entries 为脚本内部别名）
        self.assertEqual(result["data"]["keys"], entries)

    def test_add_creates_marked_block_and_file_mode(self) -> None:
        path = self.write_auth_keys("khcops", f"{PUB_B} manual\n")
        result = self.run_verb("keys.add", {"user": "khcops", "publicKey": PUB_A, "label": "added"})
        self.assertTrue(result["ok"])
        self.assertTrue(result["data"]["added"])
        text = read_text(path) or ""
        self.assertIn(HOST_SCRIPT.MARK_BEGIN, text)
        self.assertIn(HOST_SCRIPT.MARK_END, text)
        self.assertIn("added", text)
        self.assertLess(text.index(HOST_SCRIPT.MARK_BEGIN), text.index("added"))
        self.assertEqual(file_mode(path), 0o600)
        self.assertEqual(result["data"]["fingerprint"], fingerprint_of(PUB_A))

    def test_add_duplicate_key_conflict(self) -> None:
        self.write_auth_keys("khcops", f"{PUB_A} first\n")
        result = self.run_verb("keys.add", {"user": "khcops", "publicKey": PUB_A, "label": "again"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_CONFLICT")

    def test_add_invalid_key_and_label(self) -> None:
        for params in (
            {"user": "khcops", "publicKey": "not-a-key"},
            {"user": "khcops", "publicKey": PUB_A, "label": "bad\nlabel"},
            {"user": "khcops", "publicKey": PUB_A, "label": "x" * 100},
        ):
            result = self.run_verb("keys.add", params)
            self.assertFalse(result["ok"], params)
            self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", params)

    def test_add_without_existing_file_creates_markers(self) -> None:
        result = self.run_verb("keys.add", {"user": "khcops", "publicKey": PUB_A, "label": "new"})
        self.assertTrue(result["ok"])
        text = read_text(self.auth_keys_path("khcops")) or ""
        self.assertTrue(text.startswith(HOST_SCRIPT.MARK_BEGIN))

    def test_remove_managed_key(self) -> None:
        self.write_auth_keys(
            "khcops",
            f"{PUB_B} manual\n{HOST_SCRIPT.MARK_BEGIN}\n{PUB_A} first\n{HOST_SCRIPT.MARK_END}\n",
        )
        result = self.run_verb("keys.remove", {"user": "khcops", "fingerprint": fingerprint_of(PUB_A)})
        self.assertTrue(result["ok"])
        self.assertTrue(result["data"]["removed"])
        text = read_text(self.auth_keys_path("khcops")) or ""
        self.assertNotIn("first", text)
        self.assertIn("manual", text)
        self.assertIn(HOST_SCRIPT.MARK_BEGIN, text)

    def test_remove_manual_key_protected(self) -> None:
        self.write_auth_keys("khcops", f"{PUB_B} manual\n")
        result = self.run_verb("keys.remove", {"user": "khcops", "fingerprint": fingerprint_of(PUB_B)})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")

    def test_remove_hub_key_protected(self) -> None:
        self.write_auth_keys(
            "khcops",
            f"{HOST_SCRIPT.MARK_BEGIN}\n{PUB_HUB} khc-hub-hub1\n{PUB_A} other\n{HOST_SCRIPT.MARK_END}\n",
        )
        result = self.run_verb("keys.remove", {"user": "khcops", "fingerprint": fingerprint_of(PUB_HUB)})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")

    def test_remove_last_key_rejected(self) -> None:
        self.write_auth_keys("khcops", f"{HOST_SCRIPT.MARK_BEGIN}\n{PUB_A} only\n{HOST_SCRIPT.MARK_END}\n")
        result = self.run_verb("keys.remove", {"user": "khcops", "fingerprint": fingerprint_of(PUB_A)})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_LAST_KEY")

    def test_remove_unknown_fingerprint(self) -> None:
        self.write_auth_keys("khcops", f"{HOST_SCRIPT.MARK_BEGIN}\n{PUB_A} only\n{HOST_SCRIPT.MARK_END}\n")
        result = self.run_verb("keys.remove", {"user": "khcops", "fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

    def test_unknown_user_rejected(self) -> None:
        for verb in ("keys.list", "keys.remove"):
            result = self.run_verb(verb, {"user": "no-such-user", "fingerprint": "SHA256:abc"})
            self.assertFalse(result["ok"], verb)
            self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", verb)

    def test_list_ssh_users_filters_and_marks_restricted_keys(self) -> None:
        root_home = os.path.join(self.tmp, "root")
        ubuntu_home = os.path.join(self.tmp, "home", "ubuntu")
        khcops_home = os.path.join(self.tmp, "home", "khcops")
        app_home = os.path.join(self.tmp, "opt", "khc", "apps", "app-foo")
        for d in (root_home, ubuntu_home, khcops_home, app_home):
            os.makedirs(d, exist_ok=True)
        HOST_SCRIPT.USER_HOME_MAP = {}
        passwd_path = os.path.join(self.tmp, "passwd")
        _write(
            passwd_path,
            "\n".join(
                [
                    f"root:x:0:0:root:{root_home}:/bin/bash",
                    "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
                    f"ubuntu:x:1000:1000:Ubuntu:{ubuntu_home}:/bin/bash",
                    f"khcops:x:998:998:KHC:{khcops_home}:/bin/sh",
                    f"khc-app-foo:x:1001:1001:App:{app_home}:/bin/bash",
                    "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
                ]
            )
            + "\n",
        )
        HOST_SCRIPT.PASSWD_PATH = passwd_path
        self.write_script_config(user="khcops", hubKeyFingerprint=fingerprint_of(PUB_HUB))
        self.write_sshd_config("Port 2222\nPermitRootLogin no\n")
        _write(
            os.path.join(root_home, ".ssh", "authorized_keys"),
            f'no-port-forwarding,command="echo Please login as ubuntu" {PUB_A} oracle-trap\n',
            mode=0o600,
        )
        _write(
            os.path.join(ubuntu_home, ".ssh", "authorized_keys"),
            f"{PUB_B} my-key\n",
            mode=0o600,
        )

        res_root = self.run_verb("keys.list", {"user": "root"})
        self.assertTrue(res_root["ok"])
        data = res_root["data"]
        users = data["users"]
        self.assertEqual([u["user"] for u in users], ["root", "ubuntu", "khcops"])
        self.assertEqual([u["role"] for u in users], ["login", "login", "channel"])
        self.assertEqual(data["defaultLoginUser"], "ubuntu")
        self.assertEqual(data["loginKeyCount"], 0)
        self.assertTrue(data["keys"][0]["restricted"])
        self.assertEqual(data["sshd"]["port"], 2222)
        self.assertEqual(data["sshd"]["permitRootLogin"], "no")
        self.assertTrue(data["sshd"]["passwordAuthentication"])

        res_ubuntu = self.run_verb("keys.list", {"user": "ubuntu"})
        self.assertTrue(res_ubuntu["ok"])
        self.assertEqual(res_ubuntu["data"]["loginKeyCount"], 1)
        self.assertFalse(res_ubuntu["data"]["keys"][0]["restricted"])

    def test_ssh_set_auth_dropin_fallback_lockout_and_rollback(self) -> None:
        self.add_user("root", os.path.join(self.tmp, "root"))
        self.add_user("ubuntu")
        self.add_user("khcops")
        self.write_script_config(user="khcops", hubKeyFingerprint=fingerprint_of(PUB_HUB))
        self.write_auth_keys("khcops", f"{HOST_SCRIPT.MARK_BEGIN}\n{PUB_HUB} khc-hub-hub1\n{HOST_SCRIPT.MARK_END}\n")
        dropin_dir = os.path.join(self.etc_root, "ssh", "sshd_config.d")
        os.makedirs(dropin_dir, exist_ok=True)
        self.write_sshd_config("Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin no\nPasswordAuthentication yes\n")

        # 1) 无可登录公钥（哪怕有受限陷阱公钥）拒绝关闭密码登录 -> E_LOCKOUT
        self.write_auth_keys("root", f'command="echo nope" {PUB_A} trap\n')
        res_lock = self.run_verb("ssh.set-auth", {"passwordAuthentication": False, "user": "root"})
        self.assertFalse(res_lock["ok"])
        self.assertEqual(res_lock["error"]["code"], "E_LOCKOUT")

        # 不能拿 khcops 运维通道账号去关密码登录
        res_chan = self.run_verb("ssh.set-auth", {"passwordAuthentication": False, "user": "khcops"})
        self.assertFalse(res_chan["ok"])
        self.assertEqual(res_chan["error"]["code"], "E_BAD_REQUEST")

        # 2) 为 root 添加正常公钥后关闭密码：写入 00-khc-ssh.conf、自动放行 PermitRootLogin prohibit-password、sshd -t + reload
        res_add = self.run_verb("keys.add", {"user": "root", "publicKey": PUB_B, "label": "admin-key"})
        self.assertTrue(res_add["ok"])
        res_off = self.run_verb("ssh.set-auth", {"passwordAuthentication": False, "user": "root"})
        self.assertTrue(res_off["ok"], res_off)
        dropin_file = os.path.join(dropin_dir, "00-khc-ssh.conf")
        dropin_text = read_text(dropin_file) or ""
        self.assertIn("PasswordAuthentication no", dropin_text)
        self.assertIn("PubkeyAuthentication yes", dropin_text)
        self.assertIn("PermitRootLogin prohibit-password", dropin_text)
        self.assertFalse(res_off["data"]["sshd"]["passwordAuthentication"])
        self.assertEqual(res_off["data"]["sshd"]["permitRootLogin"], "prohibit-password")
        self.assertIn(["sshd", "-t"], self.runner.commands("sshd"))
        self.assertIn(["systemctl", "reload", "ssh"], self.runner.commands("systemctl"))

        # 3) 密码关闭状态下，删除最后一把可登录公钥会被拦截（即使旁边还有一条受限陷阱公钥）
        res_del = self.run_verb("keys.remove", {"user": "root", "fingerprint": fingerprint_of(PUB_B)})
        self.assertFalse(res_del["ok"])
        self.assertEqual(res_del["error"]["code"], "E_LAST_KEY")

        # 4) Peer --peer 模式放行 ssh.set-auth 开启密码
        res_peer_on = HOST_SCRIPT.main(
            ["--peer", "ssh.set-auth"],
            json.dumps({"passwordAuthentication": True, "user": "root"}),
        )
        self.assertTrue(res_peer_on["ok"], res_peer_on)
        self.assertTrue(res_peer_on["data"]["sshd"]["passwordAuthentication"])

        # 5) 无 Include 时的主配置文件顶部受管块 + sshd -t 失败自动回滚
        main_cfg = os.path.join(self.etc_root, "ssh", "sshd_config")
        self.write_sshd_config("Port 22\nPasswordAuthentication yes\n")
        res_inline = self.run_verb("ssh.set-auth", {"passwordAuthentication": False, "user": "root"})
        self.assertTrue(res_inline["ok"], res_inline)
        self.assertFalse(os.path.exists(dropin_file))
        self.assertTrue((read_text(main_cfg) or "").startswith("# >>> khc sshd managed >>>"))

        before_bad = read_text(main_cfg)
        self.runner.on("sshd", lambda _argv, _inp: (255, "", "bad directive"))
        res_bad = self.run_verb("ssh.set-auth", {"passwordAuthentication": True, "user": "root"})
        self.assertFalse(res_bad["ok"])
        self.assertEqual(res_bad["error"]["code"], "E_INVALID")
        self.assertEqual(read_text(main_cfg), before_bad)

    def test_auth_keys_sandbox_escape_on_erofs(self) -> None:
        ubuntu_home = self.add_user("ubuntu")
        target = os.path.join(ubuntu_home, ".ssh", "authorized_keys")
        HOST_SCRIPT.TUNE_USE_SYSTEMD_RUN = True
        with mock.patch.object(HOST_SCRIPT, "os") as mock_os:
            mock_os.path = os.path
            mock_os.chmod = os.chmod
            mock_os.chown = os.chown
            mock_os.stat = os.stat
            mock_os.makedirs.side_effect = OSError(errno.EROFS, "Read-only file system")
            captured: list[tuple[list[str], str | None]] = []

            def run_inline(argv, input_text=None, timeout=None):
                captured.append((list(argv), input_text))
                # 在真实临时路径下执行内联 Python，确保 _AUTH_KEYS_WRITE_PY 语法和行为 100% 合法
                py_idx = argv.index("-c")
                proc = subprocess.run(
                    [sys.executable, "-c", argv[py_idx + 1], *argv[py_idx + 2 :]],
                    input=input_text,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                return proc.returncode, proc.stdout, proc.stderr

            HOST_SCRIPT.RUNNER = run_inline
            res = self.run_verb("keys.add", {"user": "ubuntu", "publicKey": PUB_A, "label": "u-key"})
            self.assertTrue(res["ok"], res)
            self.assertEqual(captured[0][0][0], "systemd-run")
            self.assertEqual(file_mode(os.path.dirname(target)), 0o700)
            self.assertEqual(file_mode(target), 0o600)
            self.assertIn("u-key", read_text(target) or "")


# ===========================================================================
# 脚本：防火墙（fw.*）
# ===========================================================================


class ScriptFirewallTests(ScriptTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.write_script_config(hubWgIp="10.8.0.1", hubId="hub1")
        self.write_sshd_config("# test\nPort 22\nPort 2222\n")
        self.write_wg_conf("wg0.conf", "[Interface]\nAddress = 10.8.0.12/24\nListenPort = 51821\n")
        self.nft_check_rc = 0
        self.nft_apply_rc = 0
        self.table_present = True
        self.live_table = ""  # apply 后回读到的"线上表"（走查 #5 回读校验）
        self.apply_goes_live = True  # False = nft -f 成功但规则没进表（静默失败）
        self.systemd_run_rc = 0
        self.timer_stop_rc = 0
        self.nft_inputs: list[str] = []
        self.runner.on("nft", self._nft)
        self.runner.on("systemd-run", lambda argv, _i: (self.systemd_run_rc, "", "systemd-run failed"))
        self.runner.on("systemctl", self._systemctl)

    def _nft(self, argv, input_text):
        if argv[1] == "-c":
            self.nft_inputs.append(input_text or "")
            return self.nft_check_rc, "", "syntax error" if self.nft_check_rc else ""
        if argv[1] == "-f":
            self.nft_inputs.append(input_text or "")
            if self.nft_apply_rc == 0 and self.apply_goes_live:
                # 模拟真实 nft：apply 成功后 `list table` 能读回表体
                self.live_table = (input_text or "").split("delete table inet khc_fw\n", 1)[-1]
            return self.nft_apply_rc, "", "apply failed" if self.nft_apply_rc else ""
        if argv[1:4] == ["-n", "list", "table"] or argv[1:3] == ["list", "table"]:
            if self.table_present:
                return 0, self.live_table or "table inet khc_fw {\n}\n", ""
            return 1, "", "no such table"
        if argv[1:3] == ["list", "tables"]:
            return 0, "table inet filter\ntable ip nat\n", ""
        if argv[1] == "delete":
            self.table_present = False
            return 0, "", ""
        return 0, "", ""

    def _systemctl(self, argv, _input):
        sub = argv[1] if len(argv) > 1 else ""
        if sub == "stop":
            return self.timer_stop_rc, "", "unit not found" if self.timer_stop_rc else ""
        return 0, "", ""

    def _apply(self, rules, rev="none"):
        return self.run_verb("fw.apply", {"rules": rules, "baseRev": rev})

    def test_show_unsupported_without_nft(self) -> None:
        HOST_SCRIPT.NFT_AVAILABLE = False
        result = self.run_verb("fw.show")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_UNSUPPORTED")

    def test_ssh_ports_use_actual_listening_sockets(self) -> None:
        # /proc/net/tcp：22(0x16) 与 2222(0x8AE) LISTEN，inode 9001/9002
        os.makedirs(os.path.join(self.proc_root, "net"), exist_ok=True)
        _write(
            os.path.join(self.proc_root, "net", "tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9001 1 0\n"
            "   1: 00000000:08AE 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9002 1 0\n",
        )
        sshd_dir = os.path.join(self.proc_root, "777")
        os.makedirs(os.path.join(sshd_dir, "fd"), exist_ok=True)
        _write(os.path.join(sshd_dir, "comm"), "sshd\n")
        for fd, inode in (("3", "9001"), ("4", "9002")):
            link = os.path.join(sshd_dir, "fd", fd)
            os.symlink(f"socket:[{inode}]", link)
        ports = HOST_SCRIPT._ssh_ports()
        self.assertIn(22, ports)
        self.assertIn(2222, ports)
        self.assertIn(22, HOST_SCRIPT.protected_ports()["ssh"])
        # 测试环境无 khc_agent 进程 -> Agent 入口端口为空（P1-B：不再硬编码 8880）
        self.assertEqual(HOST_SCRIPT._agent_ports(), [])

    def test_show_locked_rules_and_defaults(self) -> None:
        result = self.run_verb("fw.show")
        self.assertTrue(result["ok"])
        data = result["data"]
        self.assertEqual(data["rev"], "none")
        self.assertEqual(data["managedCount"], 0)
        locked = {rule["id"]: rule for rule in data["lockedRules"]}
        self.assertIn("__ssh_22", locked)
        self.assertIn("__ssh_2222", locked)
        self.assertNotIn("__wg_51820", locked)
        self.assertIn("__wg_51821", locked)
        # 无 khc_agent 进程时不生成 __fixed 条目（端口按进程实测，非硬编码）
        self.assertFalse([rule_id for rule_id in locked if rule_id.startswith("__fixed_")])
        self.assertIn("__hub", locked)
        self.assertEqual(data["protected"]["hubWgIp"], "10.8.0.1")
        self.assertEqual(data["baseRev"], data["rev"])
        self.assertTrue(all(rule.get("lockReason") for rule in data["lockedRules"]))
        self.assertTrue(all(rule.get("lockReason") is None for rule in data["rules"] if not rule["locked"]))
        self.assertIsNone(data["pending"])
        self.assertIsNone(data["confirmedAt"])
        self.assertIsNone(data["rolledBackAt"])
        self.assertIn("sshd", data)
        self.assertIsInstance(data["sshd"]["passwordAuthentication"], bool)
        self.assertIsInstance(data["sshd"]["ports"], list)

    def test_apply_happy_path(self) -> None:
        result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "10.0.0.0/8", "note": "web"}])
        self.assertTrue(result["ok"], result)
        data = result["data"]
        self.assertTrue(data["token"])
        # nft -c -f -> nft list table -> systemd-run -> nft -f 顺序
        nft_calls = self.runner.commands("nft")
        self.assertEqual([call[1] for call in nft_calls][:3], ["-c", "list", "-f"])
        self.assertTrue(self.runner.commands("systemd-run"))
        state = json.loads(read_text(os.path.join(self.state_dir, "fw.state.json")) or "{}")
        self.assertEqual(state["rules"][0]["id"], "r1")
        self.assertEqual(state["rev"], data["rev"])
        self.assertEqual(state["pending"]["token"], data["token"])
        self.assertTrue(os.path.isfile(os.path.join(self.state_dir, "fw.backup.nft")))
        self.assertIn("8080", self.nft_inputs[0])

    def test_apply_requires_base_rev(self) -> None:
        result = self._apply([], rev="")
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

    def test_apply_conflict_on_rev(self) -> None:
        self._apply([])
        result = self._apply([], rev="deadbeefdeadbeef")
        self.assertEqual(result["error"]["code"], "E_CONFLICT")

    def test_apply_ignores_reserved_locked_rules_from_ui(self) -> None:
        reserved = [
            {"id": "__ssh_22", "action": "allow", "proto": "tcp", "port": "22", "source": "0.0.0.0/0", "note": ""},
            {"id": "__hub", "action": "allow", "proto": "", "port": "", "source": "10.8.0.1", "note": ""},
        ]
        result = self._apply([*reserved, {"id": "r1", "action": "allow", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0", "note": ""}])
        self.assertTrue(result["ok"], result)
        state = json.loads(read_text(os.path.join(self.state_dir, "fw.state.json")) or "{}")
        self.assertEqual([rule["id"] for rule in state["rules"]], ["r1"])

    def test_apply_lockout_on_protected_port(self) -> None:
        result = self._apply([{"action": "deny", "proto": "tcp", "port": "22", "source": "0.0.0.0/0"}])
        self.assertEqual(result["error"]["code"], "E_LOCKOUT")
        self.assertEqual(self.runner.commands("systemd-run"), [])
        self.assertFalse([call for call in self.runner.commands("nft") if call[1] == "-f"])

    def test_apply_lockout_on_hub_source(self) -> None:
        # P1-B：源网段维度不再触发 E_LOCKOUT——只按协议+端口判定，
        # deny 非保护端口即使源网段覆盖 Hub WG 网段也应通过
        result = self._apply([{"action": "deny", "proto": "tcp", "port": "8080", "source": "10.8.0.0/24"}])
        self.assertTrue(result["ok"], result)
        result = self._apply(
            [{"action": "deny", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0"}],
            rev=result["data"]["rev"],
        )
        self.assertTrue(result["ok"], result)

    def test_apply_lockout_proto_mismatch_is_allowed(self) -> None:
        # P1-B：按协议匹配——SSH 是 TCP、WG 是 UDP，协议不匹配的 deny 不再误拦
        rules = [
            {"action": "deny", "proto": "udp", "port": "22", "source": "0.0.0.0/0"},
            {"action": "deny", "proto": "tcp", "port": "51820", "source": "0.0.0.0/0"},
            {"action": "deny", "proto": "udp", "port": "1-1024", "source": "0.0.0.0/0"},
        ]
        result = self._apply(rules)
        self.assertTrue(result["ok"], result)
        # 端口留空=全部端口，协议相同时覆盖保护端口 -> 仍然拒绝
        # （lockout 检查在 baseRev 冲突检查之前，无需刷新 rev）
        for proto in ("tcp", "udp"):
            result = self._apply([{"action": "deny", "proto": proto, "source": "0.0.0.0/0"}])
            self.assertEqual(result["error"]["code"], "E_LOCKOUT", proto)

    def test_agent_ports_from_running_agent_process(self) -> None:
        # /proc/net/tcp：8443(0x20FB) LISTEN，inode 9100；pid 888 是 khc_agent 进程
        os.makedirs(os.path.join(self.proc_root, "net"), exist_ok=True)
        _write(
            os.path.join(self.proc_root, "net", "tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:20FB 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9100 1 0\n",
        )
        write_proc(
            self.proc_root,
            888,
            comm="python3",
            cmdline="/usr/bin/python3 /opt/khc-agent/khc_agent.py run --port 8443",
        )
        agent_dir = os.path.join(self.proc_root, "888", "fd")
        os.makedirs(agent_dir, exist_ok=True)
        os.symlink("socket:[9100]", os.path.join(agent_dir, "5"))
        self.assertEqual(HOST_SCRIPT._agent_ports(), [8443])
        # 其它进程持有同端口不计入；cmdline 不含 khc_agent 的进程不计入
        write_proc(self.proc_root, 889, comm="python3", cmdline="/usr/bin/python3 other.py --port 8443")
        agent2_dir = os.path.join(self.proc_root, "889", "fd")
        os.makedirs(agent2_dir, exist_ok=True)
        os.symlink("socket:[9100]", os.path.join(agent2_dir, "5"))
        self.assertEqual(HOST_SCRIPT._agent_ports(), [8443])

    def test_show_and_apply_protect_agent_port(self) -> None:
        # 有 khc_agent 进程监听 8443 时：fw.show 出现 __fixed_8443；deny 8443 -> E_LOCKOUT
        os.makedirs(os.path.join(self.proc_root, "net"), exist_ok=True)
        _write(
            os.path.join(self.proc_root, "net", "tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:20FB 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9100 1 0\n",
        )
        write_proc(
            self.proc_root,
            888,
            comm="python3",
            cmdline="/usr/bin/python3 /opt/khc-agent/khc_agent.py run --port 8443",
        )
        agent_dir = os.path.join(self.proc_root, "888", "fd")
        os.makedirs(agent_dir, exist_ok=True)
        os.symlink("socket:[9100]", os.path.join(agent_dir, "5"))

        shown = self.run_verb("fw.show")
        self.assertTrue(shown["ok"], shown)
        locked = {rule["id"]: rule for rule in shown["data"]["lockedRules"]}
        self.assertIn("__fixed_8443", locked)
        self.assertEqual(shown["data"]["protected"]["fixedPorts"], [8443])
        ruleset = HOST_SCRIPT.build_ruleset([])
        self.assertIn("tcp dport { 8443 } accept", ruleset)

        result = self._apply([{"action": "deny", "proto": "tcp", "port": "8443", "source": "0.0.0.0/0"}])
        self.assertEqual(result["error"]["code"], "E_LOCKOUT")
        # 协议不匹配（deny udp/8443）不拦
        result = self._apply([{"action": "deny", "proto": "udp", "port": "8443", "source": "0.0.0.0/0"}])
        self.assertTrue(result["ok"], result)

    def test_apply_lockout_on_all_ports_is_allowed_for_readonly_ports_but_not_protected(self) -> None:
        # 端口留空=全部端口，包含受保护端口 -> 拒绝
        result = self._apply([{"action": "deny", "proto": "udp"}])
        self.assertEqual(result["error"]["code"], "E_LOCKOUT")

    def test_apply_nft_syntax_check_failure(self) -> None:
        self.nft_check_rc = 1
        result = self._apply([])
        self.assertEqual(result["error"]["code"], "E_INVALID")
        self.assertEqual(self.runner.commands("systemd-run"), [])

    def test_apply_rollback_scheduler_failure_keeps_firewall(self) -> None:
        self.systemd_run_rc = 1
        result = self._apply([])
        self.assertEqual(result["error"]["code"], "E_UNSUPPORTED")
        self.assertFalse([call for call in self.runner.commands("nft") if call[1] == "-f"])

    def test_apply_failure_restores_backup(self) -> None:
        self.table_present = True
        apply_calls = 0
        orig_nft = self._nft

        def fail_apply_only(argv, input_text):
            nonlocal apply_calls
            if argv[1] == "-f":
                apply_calls += 1
                self.nft_inputs.append(input_text or "")
                if apply_calls == 1:
                    return 1, "", "apply failed"
                return 0, "", ""
            return orig_nft(argv, input_text)

        self.runner.on("nft", fail_apply_only)
        result = self._apply([])
        self.assertEqual(result["error"]["code"], "E_INVALID")
        self.assertEqual(len([call for call in self.runner.commands("systemctl") if call[1] == "stop"]), 1)
        applies = [call for call in self.runner.commands("nft") if call[1] == "-f"]
        self.assertEqual(len(applies), 2)  # 失败的 apply + 一次恢复备份
        self.assertIn("table inet khc_fw", self.nft_inputs[-1])

    def test_apply_readback_consistent_passes(self) -> None:
        # 走查 #5：apply 成功且回读一致 → 正常返回（nft 调用顺序多一次 list）
        result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "10.0.0.0/8", "note": "web"}])
        self.assertTrue(result["ok"], result)
        nft_calls = [call[1] for call in self.runner.commands("nft")]
        self.assertEqual(nft_calls[:4], ["-c", "list", "-f", "list"])  # 末次为回读校验

    def test_apply_readback_silent_failure_rejected(self) -> None:
        # nft -f 返回 0 但规则没进表（静默失败）→ E_FW_VERIFY；
        # 立即取消定时器并当场恢复备份表（不依赖未写 pending 的 60s 定时器）
        self.apply_goes_live = False
        result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "10.0.0.0/8", "note": ""}])
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["error"]["code"], "E_FW_VERIFY")
        self.assertIn("回读校验失败", result["error"]["message"])
        self.assertIn("已立即回滚", result["error"]["message"])
        self.assertTrue(self.runner.commands("systemd-run"))
        self.assertEqual(len([call for call in self.runner.commands("systemctl") if call[1] == "stop"]), 1)
        applies = [call for call in self.runner.commands("nft") if call[1] == "-f"]
        self.assertEqual(len(applies), 2)  # 失败的 apply + 立即恢复备份
        self.assertFalse(os.path.exists(os.path.join(self.state_dir, "fw.state.json")))
        # 幂等：rev 仍为 none，下一次 apply 不需要刷新 baseRev
        again = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "10.0.0.0/8", "note": ""}])
        self.assertEqual(again["error"]["code"], "E_FW_VERIFY")

    def test_apply_readback_partial_missing_rule_reports_diff(self) -> None:
        # 部分规则缺失：错误信息带可读差异摘要（缺哪条、什么协议端口）
        self.apply_goes_live = False
        self.live_table = (
            "table inet khc_fw {\n"
            "\tchain input {\n"
            "\t\ttype filter hook input priority filter - 5; policy accept;\n"
            '\t\tct state { "established", "related" } accept\n'
            '\t\tiifname "lo" accept\n'
            "\t\ttcp dport { 22, 2222 } accept\n"
            "\t\tudp dport 51821 accept\n"
            "\t\tip saddr 10.8.0.1 accept\n"
            "\t}\n"
            "}\n"
        )
        result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0", "note": ""}])
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["error"]["code"], "E_FW_VERIFY")
        self.assertIn("缺规则", result["error"]["message"])
        self.assertIn("8080", result["error"]["message"])

    def test_apply_readback_table_missing(self) -> None:
        # 回读时表整个不存在 → 判失败且提示可操作信息
        self.table_present = False
        result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0", "note": ""}])
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["error"]["code"], "E_FW_VERIFY")
        self.assertIn("nft 表读取失败", result["error"]["message"])

    def test_confirm_persists_and_stops_timer(self) -> None:
        applied = self._apply([{"action": "allow", "proto": "tcp", "port": "9000", "source": "0.0.0.0/0"}])
        token = applied["data"]["token"]
        result = self.run_verb("fw.confirm", {"token": token})
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["data"]["confirmed"])
        self.assertTrue(os.path.isfile(os.path.join(self.state_dir, "fw.nft")))
        unit_path = os.path.join(self.unit_dir, "khc-fw.service")
        self.assertTrue(os.path.isfile(unit_path))
        self.assertIn("After=network-pre.target nftables.service", read_text(unit_path) or "")
        state = json.loads(read_text(os.path.join(self.state_dir, "fw.state.json")) or "{}")
        self.assertIsNone(state["pending"])
        stop_calls = [call for call in self.runner.commands("systemctl") if call[1] == "stop"]
        self.assertEqual(stop_calls[0][2], f"khc-fw-rollback-{token}.timer")

    def test_confirm_without_pending_conflict(self) -> None:
        result = self.run_verb("fw.confirm", {"token": "abcdef12"})
        self.assertEqual(result["error"]["code"], "E_CONFLICT")

    def test_confirm_timer_stop_failure_conflict(self) -> None:
        applied = self._apply([])
        self.timer_stop_rc = 1
        result = self.run_verb("fw.confirm", {"token": applied["data"]["token"]})
        self.assertEqual(result["error"]["code"], "E_CONFLICT")

    def test_rollback_restores_previous_state(self) -> None:
        # 预置旧状态与备份
        old_state = {"rev": "oldrev", "rules": [{"id": "old", "action": "allow", "proto": "tcp", "port": "1", "source": "0.0.0.0/0", "note": ""}], "pending": None}
        _write(os.path.join(self.state_dir, "fw.state.json"), json.dumps(old_state), 0o600)
        _write(os.path.join(self.state_dir, "fw.nft"), "table inet khc_fw {}\n", 0o644)
        applied = self._apply([{"action": "allow", "proto": "tcp", "port": "7000", "source": "0.0.0.0/0"}], rev="oldrev")
        token = applied["data"]["token"]
        result = self.run_verb("__fw_rollback", {"token": token})
        self.assertTrue(result["ok"])
        self.assertTrue(result["data"]["rolledBack"])
        self.assertIn("delete table inet khc_fw", self.nft_inputs[-1])
        state = json.loads(read_text(os.path.join(self.state_dir, "fw.state.json")) or "{}")
        self.assertEqual(state["rev"], "oldrev")
        self.assertIsNone(state["pending"])
        self.assertIn("rolledBackAt", state)

    def test_rollback_without_pending_is_noop(self) -> None:
        result = self.run_verb("__fw_rollback", {"token": "abcdef12"})
        self.assertTrue(result["ok"])
        self.assertFalse(result["data"]["rolledBack"])

    def test_normalize_rules_allows_all_ports(self) -> None:
        rules = HOST_SCRIPT.normalize_rules([{"action": "deny", "proto": "tcp"}])
        self.assertEqual(rules[0]["port"], "")
        self.assertEqual(rules[0]["source"], "0.0.0.0/0")

    def test_normalize_rules_validation(self) -> None:
        bad_cases = (
            "rules",
            [{"action": "deny", "proto": "http"}],
            [{"action": "allow", "proto": "icmp"}],
            [{"action": "allow", "proto": "tcp", "port": "0"}],
            [{"action": "allow", "proto": "tcp", "port": "9-1"}],
            [{"action": "allow", "proto": "tcp", "port": "22", "source": "10.0.0.0/33"}],
            [{"id": "a", "action": "allow", "proto": "tcp"}, {"id": "a", "action": "allow", "proto": "tcp"}],
            [{"id": "bad id", "action": "allow", "proto": "tcp"}],
            [{"action": "allow", "proto": "tcp", "note": "x" * 300}],
        )
        for bad in bad_cases:
            with self.assertRaises(HOST_SCRIPT.HostError, msg=bad):
                HOST_SCRIPT.normalize_rules(bad)

    def test_rule_lockout_reason(self) -> None:
        protected = {"tcp": [22, 8443], "udp": [51820]}
        # allow 永不拦截
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "allow", "proto": "tcp", "port": "22", "source": "0.0.0.0/0"}, protected))
        # 协议+端口命中 -> 拦
        self.assertIsNotNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "22", "source": "0.0.0.0/0"}, protected))
        self.assertIsNotNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "udp", "port": "51820", "source": "0.0.0.0/0"}, protected))
        self.assertIsNotNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "8443", "source": "0.0.0.0/0"}, protected))
        # 端口范围覆盖保护端口 -> 拦
        self.assertIsNotNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "1-9000", "source": "0.0.0.0/0"}, protected))
        # 端口留空=全部端口 -> 拦
        self.assertIsNotNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "", "source": "0.0.0.0/0"}, protected))
        # P1-B：协议不匹配 -> 不拦（SSH 是 TCP、WG 是 UDP）
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "udp", "port": "22", "source": "0.0.0.0/0"}, protected))
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "51820", "source": "0.0.0.0/0"}, protected))
        # P1-B：源网段维度不再参与判定——非保护端口即使源覆盖 Hub WG 网段也不拦
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "8080", "source": "10.8.0.0/24"}, protected))
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0"}, protected))
        self.assertIsNone(HOST_SCRIPT.rule_lockout_reason({"action": "deny", "proto": "tcp", "port": "8080", "source": "192.168.0.0/16"}, protected))

    def test_build_ruleset_shape(self) -> None:
        rules = [
            {"id": "r1", "action": "deny", "proto": "tcp", "port": "9000-9100", "source": "1.2.3.0/24", "note": "x"},
            {"id": "r2", "action": "allow", "proto": "udp", "port": "", "source": "::/0", "note": ""},
        ]
        text = HOST_SCRIPT.build_ruleset(rules)
        self.assertTrue(
            text.startswith("table inet khc_fw {}\ndelete table inet khc_fw\n"),
            "ruleset 必须先 delete 再重建，否则 nft 会追加旧规则",
        )
        self.assertIn("table inet khc_fw {", text)
        self.assertIn("chain input {", text)
        self.assertIn("type filter hook input priority filter - 5; policy accept;", text)
        self.assertIn("ct state established,related accept", text)
        self.assertIn('iifname "lo" accept', text)
        self.assertIn("ip saddr 10.8.0.1 accept", text)
        self.assertIn("tcp dport { 22, 2222 } accept", text)
        self.assertIn("udp dport { 51821 } accept", text)
        # 无 khc_agent 进程时不生成 Agent 入口 accept 行（端口按进程实测）
        self.assertNotIn("8880", text)
        self.assertIn("ip saddr 1.2.3.0/24 tcp dport 9000-9100 drop", text)
        self.assertIn("meta l4proto udp accept", text)
        v6 = HOST_SCRIPT.build_ruleset(
            [{"id": "r3", "action": "allow", "proto": "tcp", "port": "9443", "source": "fd00::/8", "note": ""}]
        )
        self.assertIn("ip6 saddr fd00::/8 tcp dport 9443 accept", v6)

    def test_pending_seconds_left(self) -> None:
        applied = self._apply([])
        self.assertTrue(applied["ok"])
        shown = self.run_verb("fw.show")
        pending = shown["data"]["pending"]
        self.assertEqual(pending["token"], applied["data"]["token"])
        self.assertGreaterEqual(pending["secondsLeft"], 0)
        self.assertLessEqual(pending["secondsLeft"], HOST_SCRIPT.FW_ROLLBACK_SECONDS)

    def _write_ports_json(self, entries: list[dict]) -> None:
        ports_map = {f"{item['proto']}:{item['port']}": item for item in entries}
        _write(os.path.join(self.data_dir, "ports.json"), json.dumps({"ports": ports_map}), 0o600)

    def test_version_nft_install_capability_matrix(self) -> None:
        # 1) nft 可用：不提示可安装，原因 None
        HOST_SCRIPT.NFT_AVAILABLE = True
        ok_data = self.run_verb("version")["data"]
        self.assertTrue(ok_data["nft"])
        self.assertFalse(ok_data["nftInstallable"])
        self.assertIsNone(ok_data["nftUnavailableReason"])

        # 2) nft 缺失 + 内核不支持 nf_tables -> no_kernel
        HOST_SCRIPT.NFT_AVAILABLE = False
        self.runner.on("modinfo", lambda argv, _i: (1, "", "Module nf_tables not found"))
        no_kernel = self.run_verb("version")["data"]
        self.assertFalse(no_kernel["nft"])
        self.assertFalse(no_kernel["nftInstallable"])
        self.assertEqual(no_kernel["nftUnavailableReason"], "no_kernel")

        # 3) /proc/modules 含 nf_tables + 非 root -> no_root
        _write(os.path.join(self.proc_root, "modules"), "nf_tables 262144 0 - Live 0x0\n")
        HOST_SCRIPT.ROOT_OVERRIDE = False
        no_root = self.run_verb("version")["data"]
        self.assertFalse(no_root["nftInstallable"])
        self.assertEqual(no_root["nftUnavailableReason"], "no_root")

        # 4) root + nf_tables + 无包管理器 -> no_pkg_mgr；有 apt-get -> missing_pkg + nftInstallable=True
        HOST_SCRIPT.ROOT_OVERRIDE = True
        with mock.patch.object(HOST_SCRIPT.shutil, "which", return_value=None):
            no_mgr = self.run_verb("version")["data"]
        self.assertFalse(no_mgr["nftInstallable"])
        self.assertEqual(no_mgr["nftUnavailableReason"], "no_pkg_mgr")

        with mock.patch.object(
            HOST_SCRIPT.shutil,
            "which",
            side_effect=lambda name: "/usr/bin/apt-get" if name == "apt-get" else None,
        ):
            installable = self.run_verb("version")["data"]
        self.assertTrue(installable["nftInstallable"])
        self.assertEqual(installable["nftUnavailableReason"], "missing_pkg")

    def test_allowlist_mode_ports_icmp_and_readback(self) -> None:
        self._write_ports_json(
            [
                {"app": "caddy-site", "proto": "tcp", "port": 443},
                {"app": "port-forward", "proto": "tcp", "port": 9000},
                {"app": "port-forward", "proto": "udp", "port": 5300},
                {"app": "wireguard", "proto": "udp", "port": 51821},
            ]
        )
        shown_open = self.run_verb("fw.show")["data"]
        self.assertEqual(shown_open["mode"], "open")
        self.assertFalse(shown_open["closePublicSsh"])
        self.assertEqual(shown_open["wgInterfaces"], ["wg0"])
        self.assertEqual(shown_open["wgSubnets"], ["10.8.0.0/24"])
        self.assertEqual(
            {(p["proto"], p["port"]) for p in shown_open["appPorts"]},
            {("tcp", 443), ("tcp", 9000), ("udp", 5300), ("udp", 51821)},
        )

        # allowlist 模式规则集包含 policy drop、ICMP/ICMPv6、受管应用端口与自定义规则
        applied = self.run_verb(
            "fw.apply",
            {
                "mode": "allowlist",
                "closePublicSsh": False,
                "rules": [{"id": "custom1", "action": "allow", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0", "note": ""}],
                "baseRev": "none",
            },
        )
        self.assertTrue(applied["ok"], applied)
        self.assertEqual(applied["data"]["mode"], "allowlist")
        self.assertFalse(applied["data"]["closePublicSsh"])
        ruleset = self.nft_inputs[0]
        self.assertIn("policy drop;", ruleset)
        self.assertIn("meta l4proto icmp accept", ruleset)
        self.assertIn("meta l4proto ipv6-icmp accept", ruleset)
        self.assertIn('iifname "wg0" accept', ruleset)
        self.assertIn("tcp dport { 443, 9000 } accept", ruleset)
        self.assertIn("udp dport { 5300 } accept", ruleset)
        self.assertIn("tcp dport 8080 accept", ruleset)

        shown_allow = self.run_verb("fw.show")["data"]
        self.assertEqual(shown_allow["mode"], "allowlist")
        self.assertIn("table inet khc_fw", shown_allow["liveRuleset"] or "")
        locked_ids = {rule["id"] for rule in shown_allow["lockedRules"]}
        self.assertIn("__wg_iface_wg0", locked_ids)
        self.assertIn("__app_tcp_443", locked_ids)
        self.assertIn("__app_tcp_9000", locked_ids)
        self.assertIn("__app_udp_5300", locked_ids)
        # 已在 __wg_51821 的端口不再重复生成 __app_udp_51821
        self.assertNotIn("__app_udp_51821", locked_ids)

        # 回读校验能检出 policy 不符（live 返回 policy accept 而期望 policy drop）
        self.live_table = self.live_table.replace("policy drop;", "policy accept;")
        issues = HOST_SCRIPT._fw_readback_issues(ruleset)
        self.assertTrue(any("policy drop" in item for item in issues), issues)

    def test_close_public_ssh_lockout_wg_keepalive_and_rollback(self) -> None:
        # 1) open 模式下禁止关闭公网 SSH
        bad = self.run_verb(
            "fw.apply",
            {"mode": "open", "closePublicSsh": True, "rules": [], "baseRev": "none"},
        )
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["error"]["code"], "E_BAD_REQUEST")
        self.assertNotIn("22", bad["error"]["message"])

        # 2) 先建立 open 基线并确认，再切 allowlist + closePublicSsh=True，最后模拟超时回滚
        first = self._apply([])
        self.assertTrue(first["ok"])
        self.assertTrue(self.run_verb("fw.confirm", {"token": first["data"]["token"]})["ok"])
        rev1 = first["data"]["rev"]

        # 关闭公网 SSH 时，即使配置仍保护 Agent/WG 端口
        os.makedirs(os.path.join(self.proc_root, "net"), exist_ok=True)
        _write(
            os.path.join(self.proc_root, "net", "tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:20FB 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9100 1 0\n",
        )
        write_proc(self.proc_root, 888, comm="python3", cmdline="/usr/bin/python3 /opt/khc-agent/khc_agent.py")
        os.makedirs(os.path.join(self.proc_root, "888", "fd"), exist_ok=True)
        os.symlink("socket:[9100]", os.path.join(self.proc_root, "888", "fd", "5"))

        agent_deny = self.run_verb(
            "fw.apply",
            {
                "mode": "allowlist",
                "closePublicSsh": True,
                "rules": [{"action": "deny", "proto": "tcp", "port": "8443", "source": "0.0.0.0/0"}],
                "baseRev": rev1,
            },
        )
        self.assertEqual(agent_deny["error"]["code"], "E_LOCKOUT")

        # 合法开启 closePublicSsh=True：仅在 wg0 放行内网流量（含 SSH），不全局放行 22/2222
        second = self.run_verb(
            "fw.apply",
            {
                "mode": "allowlist",
                "closePublicSsh": True,
                "rules": [],
                "baseRev": rev1,
            },
        )
        self.assertTrue(second["ok"], second)
        self.assertTrue(second["data"]["closePublicSsh"])
        ruleset = self.nft_inputs[-1]
        self.assertIn("policy drop;", ruleset)
        self.assertIn('iifname "wg0" accept', ruleset)
        self.assertNotIn("\n        tcp dport { 22, 2222 } accept", ruleset)
        self.assertIn("tcp dport { 8443 } accept", ruleset)
        self.assertIn("udp dport { 51821 } accept", ruleset)

        shown_locked = {rule["id"]: rule for rule in self.run_verb("fw.show")["data"]["lockedRules"]}
        self.assertIn("wg0", shown_locked["__ssh_22"]["source"])
        self.assertIn("10.8.0.0/24", shown_locked["__ssh_22"]["source"])

        # 未确认触发自动回滚 -> mode 与 closePublicSsh 回滚回 open / False
        rb = self.run_verb("__fw_rollback", {"token": second["data"]["token"]})
        self.assertTrue(rb["ok"])
        restored = self.run_verb("fw.show")["data"]
        self.assertEqual(restored["mode"], "open")
        self.assertFalse(restored["closePublicSsh"])

    def test_non22_ssh_ports_via_dropin_and_systemd_socket_and_manifest_sync(self) -> None:
        # 1) 清空主 sshd_config（未显式写 Port 22），仅在 sshd_config.d 写 Port 22222 -> 只放行 22222，不多余开 22
        self.write_sshd_config("# default commented #Port 22\nInclude /etc/ssh/sshd_config.d/*.conf\n")
        dropin_dir = os.path.join(self.etc_root, "ssh", "sshd_config.d")
        os.makedirs(dropin_dir, exist_ok=True)
        _write(os.path.join(dropin_dir, "99-custom.conf"), "Port 22222\n")
        self.assertEqual(HOST_SCRIPT._ssh_ports(), [22222])
        ruleset_non22 = HOST_SCRIPT.build_ruleset([], mode="allowlist")
        self.assertIn("tcp dport { 22222 } accept", ruleset_non22)
        self.assertNotIn("22,", ruleset_non22)

        # 2) systemd ssh.socket + drop-in 覆盖 ListenStream= + ESTABLISHED 连接探测（忽略 -L 随机客户端端口）
        os.remove(os.path.join(dropin_dir, "99-custom.conf"))
        _write(os.path.join(HOST_SCRIPT.SYSTEMD_UNIT_DIR, "ssh.socket"), "[Socket]\nListenStream=22\n")
        sock_d = os.path.join(HOST_SCRIPT.SYSTEMD_UNIT_DIR, "ssh.socket.d")
        os.makedirs(sock_d, exist_ok=True)
        _write(os.path.join(sock_d, "override.conf"), "[Socket]\nListenStream=\nListenStream=23333\n")
        os.makedirs(os.path.join(self.proc_root, "net"), exist_ok=True)
        _write(
            os.path.join(self.proc_root, "net", "tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:5B25 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9101 1 0\n"
            "   1: 0A000001:5B25 CB007105:9C40 01 00000000:00000000 00:00000000 00000000     0        0 9102 1 0\n"
            "   2: 7F000001:9F11 7F000001:22B8 01 00000000:00000000 00:00000000 00000000     0        0 9103 1 0\n",
        )
        sshd_dir = os.path.join(self.proc_root, "999")
        os.makedirs(os.path.join(sshd_dir, "fd"), exist_ok=True)
        _write(os.path.join(sshd_dir, "comm"), "sshd-session\n")
        os.symlink("socket:[9102]", os.path.join(sshd_dir, "fd", "3"))
        os.symlink("socket:[9103]", os.path.join(sshd_dir, "fd", "4"))
        # 23333 = 0x5B25（同时在 socket override 与 sshd-session ESTABLISHED）；0x9F11 (40721) 不在 LISTEN 中故被忽略
        self.assertEqual(HOST_SCRIPT._ssh_ports(), [23333])

        # 3) _managed_app_ports 优先读取 <DATA_DIR>/app-manifests/*.json（app_manifests.py 真实路径）
        #    并兼容历史 <DATA_DIR>/manifests/*.json 的 direct/any endpoints 与 facts.publicPorts
        manifests_dir = os.path.join(HOST_SCRIPT.DATA_DIR, "app-manifests")
        os.makedirs(manifests_dir, exist_ok=True)
        _write(
            os.path.join(manifests_dir, "sing-box--default.json"),
            json.dumps(
                {
                    "manifestId": "sing-box",
                    "instance": "default",
                    "endpoints": [{"id": "web", "protocol": "http", "bind": "loopback", "publish": "caddy", "port": 9999}],
                    "facts": {"publicPorts": "24443/udp,24444/udp"},
                }
            ),
        )
        legacy_dir = os.path.join(HOST_SCRIPT.DATA_DIR, "manifests")
        os.makedirs(legacy_dir, exist_ok=True)
        _write(
            os.path.join(legacy_dir, "directapp__default.json"),
            json.dumps(
                {
                    "manifestId": "directapp",
                    "instance": "default",
                    "endpoints": [{"id": "srv", "protocol": "tcp", "bind": "any", "publish": "direct", "port": 18080}],
                }
            ),
        )
        managed = HOST_SCRIPT._managed_app_ports()
        self.assertEqual(
            {(item["proto"], item["port"], item["app"]) for item in managed},
            {("tcp", 18080, "directapp"), ("udp", 24443, "sing-box"), ("udp", 24444, "sing-box")},
        )

        # 4) __fw_sync_apps：open 模式与 pending!=None 时跳过；已确认 allowlist 时自动同步并重渲染 ruleset
        skip_open = self.run_verb("__fw_sync_apps")
        self.assertTrue(skip_open["ok"])
        self.assertFalse(skip_open["data"]["synced"])

        applied = self.run_verb("fw.apply", {"mode": "allowlist", "rules": [], "baseRev": "none"})
        self.assertTrue(applied["ok"])
        skip_pending = self.run_verb("__fw_sync_apps")
        self.assertFalse(skip_pending["data"]["synced"])
        self.assertEqual(skip_pending["data"]["reason"], "not_active_allowlist")

        self.assertTrue(self.run_verb("fw.confirm", {"token": applied["data"]["token"]})["ok"])
        self._write_ports_json([{"app": "caddy-site", "proto": "tcp", "port": 8443}])
        synced = self.run_verb("__fw_sync_apps")
        self.assertTrue(synced["ok"], synced)
        self.assertTrue(synced["data"]["synced"])
        latest_nft = self.nft_inputs[-1]
        self.assertIn("tcp dport { 8443, 18080 } accept", latest_nft)
        self.assertIn("udp dport { 24443, 24444 } accept", latest_nft)
        # Peer 模式绝对禁止调用 __fw_sync_apps
        peer_res = HOST_SCRIPT.main(["--peer", "__fw_sync_apps"], "{}")
        self.assertEqual(peer_res["error"]["code"], "E_PEER_FORBIDDEN")

    def test_readback_canonicalizes_single_ip_cidr_and_single_port_range(self) -> None:
        # 回归：单 IP（/32、/128）与单端口区间（8080-8080）在真实 nft -n list table 输出中
        # 会被精简为裸 IP 与裸端口，不应触发 E_FW_VERIFY 误回滚。
        normalized = HOST_SCRIPT.normalize_rules(
            [
                {"id": "r1", "action": "allow", "proto": "tcp", "port": "8080-8080", "source": "1.2.3.4", "note": ""},
                {"id": "r2", "action": "allow", "proto": "udp", "port": "09000", "source": "2001:db8::1", "note": ""},
                {"id": "r3", "action": "allow", "proto": "tcp", "port": "", "source": "10.20.30.40", "note": ""},
            ]
        )
        self.assertEqual(normalized[0]["port"], "8080")
        self.assertEqual(normalized[1]["port"], "9000")
        ruleset = HOST_SCRIPT.build_ruleset(normalized, mode="allowlist")
        # 模拟真实 Debian 12 nftables v1.0.6 的 `nft -n list table inet khc_fw` 输出：
        # 剥掉 /32 与 /128、单元素 set 去掉花括号、ip saddr + meta l4proto tcp 输出为 ip protocol tcp
        self.live_table = (
            "table inet khc_fw {\n"
            "\tchain input {\n"
            "\t\ttype filter hook input priority filter - 5; policy drop;\n"
            "\t\tct state established,related accept\n"
            '\t\tiifname "lo" accept\n'
            "\t\tmeta l4proto icmp accept\n"
            "\t\tmeta l4proto ipv6-icmp accept\n"
            "\t\tip6 saddr fe80::/10 udp dport 546 accept\n"
            '\t\tiifname "wg0" accept\n'
            "\t\tip saddr 10.8.0.1 accept\n"
            "\t\ttcp dport { 22, 2222 } accept\n"
            "\t\tudp dport 51821 accept\n"
            "\t\tip saddr 1.2.3.4 tcp dport 8080 accept\n"
            "\t\tip6 saddr 2001:db8::1 udp dport 9000 accept\n"
            "\t\tip saddr 10.20.30.40 ip protocol tcp accept\n"
            "\t}\n"
            "}\n"
        )
        self.assertEqual(HOST_SCRIPT._fw_readback_issues(ruleset), [])

        # 回归：兼容数字协议号（nft -n 输出 meta l4proto 1 / 58 / 6）与服务名端口（http -> 80）
        self.live_table = (
            "table inet khc_fw {\n"
            "\tchain input {\n"
            "\t\ttype filter hook input priority -5; policy drop;\n"
            "\t\tct state 0x2,0x4 accept\n"
            '\t\tiifname "lo" accept\n'
            "\t\tmeta l4proto 1 accept\n"
            "\t\tmeta l4proto 58 accept\n"
            "\t\tip6 saddr fe80::/10 udp dport 546 accept\n"
            '\t\tiifname "wg0" accept\n'
            "\t\tip saddr 10.8.0.1 accept\n"
            "\t\ttcp dport { 22, 2222 } accept\n"
            "\t\tudp dport 51821 accept\n"
            "\t\tip saddr 1.2.3.4 tcp dport 8080 accept\n"
            "\t\tip6 saddr 2001:db8::1 udp dport 9000 accept\n"
            "\t\tip saddr 10.20.30.40 meta l4proto 6 accept\n"
            "\t}\n"
            "}\n"
        )
        self.assertEqual(HOST_SCRIPT._fw_readback_issues(ruleset), [])
        self.assertEqual(HOST_SCRIPT._canonical_port_token("http", "tcp"), "80")

        # 回归：无 WireGuard 配置时不强锁 udp/51820
        os.remove(os.path.join(self.etc_root, "wireguard", "wg0.conf"))
        self.assertEqual(HOST_SCRIPT._wg_ports(), [])

        # fw.show 在表不存在时返回 liveRuleset=None
        self.table_present = False
        shown = self.run_verb("fw.show")["data"]
        self.assertFalse(shown["tablePresent"])
        self.assertIsNone(shown["liveRuleset"])

    def test_rule_line_omits_saddr_for_zero_prefix_v4_and_v6(self) -> None:
        # P1-1：0.0.0.0/0 与 ::/0 前缀长度为 0，省略 ip/ip6 saddr 使其同时覆盖 IPv4/IPv6
        self.assertEqual(
            HOST_SCRIPT._rule_line({"action": "deny", "proto": "tcp", "port": "8080", "source": "0.0.0.0/0"}),
            "tcp dport 8080 drop",
        )
        self.assertEqual(
            HOST_SCRIPT._rule_line({"action": "allow", "proto": "tcp", "port": "8443", "source": "::/0"}),
            "tcp dport 8443 accept",
        )
        self.assertEqual(
            HOST_SCRIPT._rule_line({"action": "allow", "proto": "tcp", "port": "8443", "source": "2001:db8::/32"}),
            "ip6 saddr 2001:db8::/32 tcp dport 8443 accept",
        )
        # P2-11：allowlist 基线包含 DHCPv6 链路本地回包放行
        ruleset = HOST_SCRIPT.build_ruleset([], mode="allowlist")
        self.assertIn("ip6 saddr fe80::/10 udp dport 546 accept", ruleset)

    def test_schedule_rollback_uses_sys_executable(self) -> None:
        # P1-4：回滚定时器必须显式使用 sys.executable，不依赖 PATH 中的 python3 shebang
        applied = self._apply([])
        self.assertTrue(applied["ok"], applied)
        sd_runs = self.runner.commands("systemd-run")
        self.assertEqual(len(sd_runs), 1)
        self.assertIn(sys.executable, sd_runs[0])
        exe_idx = sd_runs[0].index(sys.executable)
        self.assertEqual(sd_runs[0][exe_idx + 1], HOST_SCRIPT.SCRIPT_PATH)
        self.assertEqual(sd_runs[0][exe_idx + 2], "__fw_rollback")

    def test_readback_restore_failure_keeps_rollback_timer_and_pending_state(self) -> None:
        # P2-1：E_FW_VERIFY 且立即恢复备份失败时，绝不取消 60s 回滚定时器，并写回 pending 兜底
        self.apply_goes_live = False
        nft_apply_calls = 0
        orig_run = HOST_SCRIPT._run

        def flaky_restore(argv, input_text=None, timeout=8.0):
            nonlocal nft_apply_calls
            if argv[:2] == [HOST_SCRIPT.NFT_BIN, "-f"]:
                nft_apply_calls += 1
                if nft_apply_calls == 2:
                    return 1, "", "nft busy"
            return orig_run(argv, input_text=input_text, timeout=timeout)

        with mock.patch.object(HOST_SCRIPT, "_run", side_effect=flaky_restore):
            result = self._apply([{"action": "allow", "proto": "tcp", "port": "8080", "source": "10.0.0.0/8", "note": ""}])
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_FW_VERIFY")
        self.assertIn("自动回滚定时器兜底", result["error"]["message"])
        # 定时器未被取消
        self.assertEqual([call for call in self.runner.commands("systemctl") if call[1] == "stop"], [])
        # pending 已写入 fw.state.json，供 60s __fw_rollback 命中
        state = json.loads(read_text(os.path.join(self.state_dir, "fw.state.json")) or "{}")
        self.assertIsInstance(state.get("pending"), dict)
        self.assertTrue(state["pending"]["token"])

    def test_fw_sync_apps_rejects_lockout_when_wg_missing_and_public_ssh_closed(self) -> None:
        # P1-2：allowlist + closePublicSsh=True 时若 WG 消失，__fw_sync_apps 必须拒绝下发避免锁死 SSH
        applied = self.run_verb(
            "fw.apply",
            {"mode": "allowlist", "closePublicSsh": True, "rules": [], "baseRev": "none"},
        )
        self.assertTrue(applied["ok"], applied)
        self.assertTrue(self.run_verb("fw.confirm", {"token": applied["data"]["token"]})["ok"])
        # 移除所有 WG 配置文件，模拟 WG 卸载或配置丢失
        os.remove(os.path.join(self.etc_root, "wireguard", "wg0.conf"))
        before_count = len(self.nft_inputs)
        res = self.run_verb("__fw_sync_apps")
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"]["code"], "E_LOCKOUT")
        self.assertEqual(len(self.nft_inputs), before_count)

    def test_uninstall_script_clears_fw_unit_and_nft_table_before_state_removal(self) -> None:
        # #225 已拍板：卸载 Agent 时必须停用/删除 khc-fw.service 并删除 inet khc_fw 表，再删状态目录
        import shutil
        import subprocess

        root = tempfile.mkdtemp(prefix="khc-uninstall-fw-")
        self.addCleanup(shutil.rmtree, root, True)
        fake_bin = os.path.join(root, "fake-bin")
        os.makedirs(fake_bin, exist_ok=True)
        log_file = os.path.join(root, "calls.log")

        for tool, body in {
            "id": "#!/bin/sh\necho 0\n",
            "systemctl": f'#!/bin/sh\necho "systemctl $*" >> "{log_file}"\nexit 0\n',
            "nft": f'#!/bin/sh\necho "nft $*" >> "{log_file}"\nexit 0\n',
        }.items():
            p = os.path.join(fake_bin, tool)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(body)
            os.chmod(p, 0o755)

        systemd_dir = os.path.join(root, "etc", "systemd", "system")
        data_dir = os.path.join(root, "var", "lib", "khc-agent", "host-ops")
        os.makedirs(systemd_dir, exist_ok=True)
        os.makedirs(data_dir, exist_ok=True)
        fw_unit = os.path.join(systemd_dir, "khc-fw.service")
        fw_state = os.path.join(data_dir, "fw.state.json")
        with open(fw_unit, "w", encoding="utf-8") as fh:
            fh.write("[Unit]\nDescription=khc-fw\n")
        with open(fw_state, "w", encoding="utf-8") as fh:
            fh.write('{"mode":"allowlist"}\n')

        script_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "uninstall.sh")
        )
        env = dict(os.environ)
        env["KHC_ROOT"] = root
        env["PATH"] = fake_bin + os.pathsep + env.get("PATH", "")
        proc = subprocess.run(
            ["bash", script_path, "--system"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertFalse(os.path.exists(fw_unit))
        self.assertFalse(os.path.exists(fw_state))
        calls = (read_text(log_file) or "").splitlines()
        self.assertIn("systemctl disable --now khc-fw.service", calls)
        self.assertIn("nft delete table inet khc_fw", calls)


# ===========================================================================
# 脚本：onboard shell 记录状态（批次 S 缺陷 2）
# ===========================================================================


class ScriptOnboardStateTests(ScriptTestBase):
    """status 上报 onboard 块：原 shell 记录 + 当前 shell（“已临时修改”可见）。"""

    def _write_record(self, text: str) -> None:
        _write(os.path.join(self.state_dir, "original-shell"), text, 0o600)

    def test_status_no_onboard_without_configured_user(self) -> None:
        self.write_script_config(hubWgIp="10.8.0.1")  # 无 user（hub self 形态）
        result = self.run_verb("status")
        self.assertTrue(result["ok"])
        self.assertNotIn("onboard", result["data"])

    def test_status_reports_temporarily_modified_shell(self) -> None:
        self.write_script_config(user="ubuntu", hubWgIp="10.8.0.1")
        self._write_record("ubuntu:/bin/bash\n")
        with mock.patch.object(HOST_SCRIPT.pwd, "getpwnam", return_value=mock.Mock(pw_shell="/bin/sh")):
            result = self.run_verb("status")
        onboard = result["data"]["onboard"]
        self.assertEqual(onboard["user"], "ubuntu")
        self.assertEqual(onboard["originalShell"], "/bin/bash")
        self.assertEqual(onboard["currentShell"], "/bin/sh")
        self.assertTrue(onboard["shellModified"])
        self.assertFalse(onboard["createdUser"])

    def test_status_reports_created_user(self) -> None:
        self.write_script_config(user="khcops", hubWgIp="10.8.0.1")
        self._write_record("khcops:__created__\n")
        with mock.patch.object(HOST_SCRIPT.pwd, "getpwnam", return_value=mock.Mock(pw_shell="/bin/sh")):
            result = self.run_verb("status")
        onboard = result["data"]["onboard"]
        self.assertTrue(onboard["createdUser"])
        self.assertIsNone(onboard["originalShell"])
        self.assertFalse(onboard["shellModified"])

    def test_status_reports_restored_shell(self) -> None:
        self.write_script_config(user="ubuntu", hubWgIp="10.8.0.1")
        self._write_record("ubuntu:/bin/bash\n")
        with mock.patch.object(HOST_SCRIPT.pwd, "getpwnam", return_value=mock.Mock(pw_shell="/bin/bash")):
            result = self.run_verb("status")
        onboard = result["data"]["onboard"]
        self.assertFalse(onboard["shellModified"])  # 已恢复原状

    def test_status_without_record_is_safe_default(self) -> None:
        """无记录（旧版本 onboard）：不显示已修改，恢复动作见适配器卸载分支测试。"""

        self.write_script_config(user="ubuntu", hubWgIp="10.8.0.1")
        with mock.patch.object(HOST_SCRIPT.pwd, "getpwnam", return_value=mock.Mock(pw_shell="/bin/sh")):
            result = self.run_verb("status")
        onboard = result["data"]["onboard"]
        self.assertIsNone(onboard["originalShell"])
        self.assertFalse(onboard["shellModified"])
        self.assertFalse(onboard["createdUser"])


# ===========================================================================
# 适配器：schema / render / known_hosts
# ===========================================================================


class AdapterRunner(FakeRunner):
    """适配器测试用的 ctx.run 替身（ssh-keygen/ssh-keyscan/ssh/systemctl/self 脚本）。"""

    def __init__(self) -> None:
        super().__init__()
        self.pubkey = PUB_A
        self.scan_stdout = ""
        self.scan_stderr = ""
        self.scan_rc = 0
        self.ssh_result: RunResult | None = None
        self.self_result: dict | None = None
        self.script_version = HOST_SCRIPT.SCRIPT_VERSION
        self.key_writes: list[str] = []

    def commands(self, base: str) -> list[list[str]]:
        return [call for call in self.calls if os.path.basename(call[0]) == base]

    def last_input(self):
        return self.inputs[-1] if self.inputs else None

    def run_in_process(self, verb: str, payload: str, state_dir: str) -> RunResult:
        """模拟进程内执行 khc-host（U4）：返回与子进程路径同形的 RunResult。

        真实实现调用模块的 main()，这里复用与子进程分支相同的注入值，
        保证「改不改进程内」对测试结果没有影响。
        """

        self.calls.append(["khc-host-inproc", verb])
        self.inputs.append(payload)
        if self.self_result is not None:
            return RunResult(cmd=["khc-host", verb], rc=0, stdout=json.dumps(self.self_result))
        return RunResult(
            cmd=["khc-host", verb],
            rc=0,
            stdout=json.dumps({"ok": True, "v": self.script_version, "data": {"verb": verb}}),
        )

    def _write_keypair(self, key_path: str) -> None:
        os.makedirs(os.path.dirname(key_path), exist_ok=True)
        with open(key_path, "w", encoding="utf-8") as handle:
            handle.write("-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEKEY\n-----END OPENSSH PRIVATE KEY-----\n")
        os.chmod(key_path, 0o600)
        with open(key_path + ".pub", "w", encoding="utf-8") as handle:
            handle.write(self.pubkey + " khc-hub-testhub\n")
        os.chmod(key_path + ".pub", 0o644)
        self.key_writes.append(key_path)

    def _default(self, cmd: list[str], input: str | None = None) -> RunResult:
        base = os.path.basename(cmd[0])
        if base == "ssh-keygen":
            if len(cmd) > 1 and cmd[1] == "-t":
                key_path = cmd[cmd.index("-f") + 1]
                self._write_keypair(key_path)
                return RunResult(cmd=cmd, rc=0)
            if len(cmd) > 1 and cmd[1] == "-y":
                return RunResult(cmd=cmd, rc=0, stdout=self.pubkey + "\n")
        if base == "ssh-keyscan":
            return RunResult(cmd=cmd, rc=self.scan_rc, stdout=self.scan_stdout, stderr=self.scan_stderr)
        if base == "ssh":
            if self.ssh_result is not None:
                return self.ssh_result
            return RunResult(
                cmd=cmd,
                rc=0,
                stdout=json.dumps({"ok": True, "v": self.script_version, "data": {"verb": cmd[-1]}}),
            )
        # 兼容带隔离参数 [python, -I, -S, khc-host(.pyc), verb] 或 [python, khc-host(.pyc), verb]
        script_idx = next(
            (i for i, arg in enumerate(cmd[1:], start=1) if str(arg).endswith(("khc-host", "khc-host.pyc"))),
            None,
        )
        if script_idx is not None and script_idx + 1 < len(cmd):
            if self.self_result is not None:
                return RunResult(cmd=cmd, rc=0, stdout=json.dumps(self.self_result))
            return RunResult(
                cmd=cmd,
                rc=0,
                stdout=json.dumps({"ok": True, "v": self.script_version, "data": {"verb": cmd[script_idx + 1]}}),
            )
        return super()._default(cmd, input)


class AdapterTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-hostops-adapter-")
        self.tmp = self._tmp.name
        self.paths = make_paths(os.path.join(self.tmp, "root"))
        self.runner = AdapterRunner()
        self.adapter = HostOps()
        self.ctx = Ctx(self.paths, command_runner=self.runner)

    def tearDown(self) -> None:
        # call_task 在后台线程里跑：终态先可见、落盘后完成，清理前先 join。
        join_kernel_tasks()
        self._tmp.cleanup()

    @staticmethod
    def config(*peers: str, hub_wg_ip: str = "10.8.0.1", hub_id: str = "hub1", **peer_overrides) -> dict:
        mapping: dict[str, dict] = {}
        defaults = {
            "a": {"host": "10.8.0.12", "hostKey": PUB_A},
            "b": {"host": "10.8.0.13", "port": 2222, "hostKey": PUB_B, "user": "khcops"},
        }
        for name in peers:
            mapping[name] = dict(defaults.get(name, {}))
            if name in peer_overrides:
                mapping[name].update(peer_overrides[name])
        return {"hubWgIp": hub_wg_ip, "hubId": hub_id, "peers": mapping}

    def apply_config(self, config: dict) -> dict:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        return kernel.handle_action(
            "host-ops",
            "apply",
            {"config": config, "idempotencyKey": "hostops-apply-1", "expectRev": 1},
        )

    def onboard(self, config: dict, params: dict | None = None) -> dict:
        return self.adapter.action_onboard(self.ctx, {"config": config, "params": params or {}})


class AdapterSchemaRenderTests(AdapterTestBase):
    def test_metadata(self) -> None:
        self.assertEqual(self.adapter.name, "host-ops")
        self.assertEqual(self.adapter.version, "1.10.0")
        self.assertEqual(self.adapter.api, 1)
        self.assertTrue(self.adapter.requires_root)
        self.assertEqual(self.adapter.ports, [])
        metadata = self.adapter.action_metadata()
        for name in ("hub_pubkey", "probe", "onboard"):
            self.assertIn(name, metadata)
            self.assertFalse(metadata[name]["write"], name)
            self.assertEqual(metadata[name]["mode"], "sync", name)
        self.assertIn("call", metadata)
        self.assertTrue(metadata["call"]["write"])
        self.assertEqual(metadata["call"]["mode"], "sync")

    def test_schema_defaults(self) -> None:
        merged, errors = validate_config(HostOps.schema, {})
        self.assertEqual(errors, [])
        self.assertEqual(merged["peers"], {})
        self.assertEqual(merged["hubWgIp"], "")
        merged, errors = validate_config(HostOps.schema, {"peers": {"a": {"host": "10.8.0.12"}}})
        self.assertEqual(errors, [])
        self.assertEqual(merged["peers"]["a"]["host"], "10.8.0.12")
        # peers 是 additionalProperties：缺省值由适配器规范化补齐
        self.adapter = HostOps()
        peers, hub_wg_ip, hub_id = self.adapter._normalize_peers(
            {"peers": {"a": {"host": "10.8.0.12", "hostKey": PUB_A}}}
        )
        self.assertTrue(peers["a"]["enabled"])
        self.assertEqual(peers["a"]["port"], 22)
        self.assertEqual(peers["a"]["user"], "khcops")
        self.assertEqual(hub_wg_ip, "")
        self.assertEqual(hub_id, "")

    def test_schema_invalid_values(self) -> None:
        for bad in (
            {"peers": []},
            {"peers": {"a": {"port": 0}}},
            {"peers": {"a": {"port": 70000}}},
            {"peers": {"a": {"enabled": "yes"}}},
            {"peers": {"a": {"host": 1}}},
        ):
            _, errors = validate_config(HostOps.schema, bad)
            self.assertTrue(errors, bad)

    def test_render_known_hosts(self) -> None:
        files = self.adapter.render(self.ctx, self.config("a", "b"))
        self.assertEqual(len(files), 1)
        item = files[0]
        self.assertEqual(item.path, self.adapter.known_hosts_path(self.ctx))
        self.assertEqual(item.mode, 0o600)
        lines = item.content.splitlines()
        self.assertTrue(lines[0].startswith("# Generated"))
        self.assertIn(f"10.8.0.12 {PUB_A}", item.content)
        self.assertIn(f"[10.8.0.13]:2222 {PUB_B}", item.content)
        # 按 peerId 排序
        self.assertLess(item.content.index("10.8.0.12"), item.content.index("[10.8.0.13]"))

    def test_render_skips_disabled_peers(self) -> None:
        config = self.config("a")
        config["peers"]["off"] = {"enabled": False}
        files = self.adapter.render(self.ctx, config)
        self.assertNotIn("off", files[0].content)
        self.assertEqual(len([line for line in files[0].content.splitlines() if not line.startswith("#")]), 1)

    def test_render_uses_wireguard_peer_address_when_host_missing(self) -> None:
        atomic_write(
            self.paths.state_file,
            json.dumps(
                {
                    "apps": {
                        "wireguard": {
                            "config": {
                                "peers": [
                                    {"name": "a", "allowedIps": ["10.8.0.12/32"]},
                                    {"name": "b", "allowedIps": []},
                                ]
                            }
                        }
                    }
                }
            ),
            mode=0o600,
        )
        config = {"peers": {"a": {"hostKey": PUB_A}}}
        files = self.adapter.render(self.ctx, config)
        self.assertIn(f"10.8.0.12 {PUB_A}", files[0].content)

    def test_render_explicit_host_wins_over_wireguard(self) -> None:
        atomic_write(
            self.paths.state_file,
            json.dumps({"apps": {"wireguard": {"config": {"peers": [{"name": "a", "allowedIps": ["10.8.0.99/32"]}]}}}}),
            mode=0o600,
        )
        files = self.adapter.render(self.ctx, {"peers": {"a": {"host": "10.8.0.12", "hostKey": PUB_A}}})
        self.assertIn(f"10.8.0.12 {PUB_A}", files[0].content)
        self.assertNotIn("10.8.0.99", files[0].content)

    def test_disabled_peer_with_incomplete_fields_tolerated(self) -> None:
        files = self.adapter.render(
            self.ctx,
            {"peers": {"off": {"enabled": False, "host": "-bad", "hostKey": "not-a-key"}, "a": {"host": "10.8.0.12", "hostKey": PUB_A}}},
        )
        content = files[0].content
        self.assertIn("10.8.0.12", content)
        self.assertNotIn("bad", content)
        self.assertEqual(len([line for line in content.splitlines() if not line.startswith("#")]), 1)

    def test_render_ipv6_host(self) -> None:
        config = {"peers": {"v6": {"host": "fd00::12", "hostKey": PUB_A}}}
        files = self.adapter.render(self.ctx, config)
        self.assertIn(f"fd00::12 {PUB_A}", files[0].content)

    def test_render_accepts_unicode_peer_id(self) -> None:
        files = self.adapter.render(self.ctx, {"peers": {"我的手机 peer": {"host": "10.8.0.12", "hostKey": PUB_A}}})
        self.assertIn(f"10.8.0.12 {PUB_A}", files[0].content)

    def test_render_keeps_host_key_verbatim(self) -> None:
        config = {"peers": {"a": {"host": "10.8.0.12", "hostKey": f"ssh-ed25519 {PUB_A.split()[1]} comment-x"}}}
        files = self.adapter.render(self.ctx, config)
        self.assertIn("comment-x", files[0].content)

    def test_render_duplicate_same_host_same_key_deduped(self) -> None:
        config = {"peers": {"a": {"host": "10.8.0.12", "hostKey": PUB_A}, "b": {"host": "10.8.0.12", "hostKey": PUB_A}}}
        files = self.adapter.render(self.ctx, config)
        self.assertEqual(files[0].content.count("10.8.0.12"), 1)

    def test_render_duplicate_host_different_key_rejected(self) -> None:
        config = {"peers": {"a": {"host": "10.8.0.12", "hostKey": PUB_A}, "b": {"host": "10.8.0.12", "hostKey": PUB_B}}}
        with self.assertRaises(ValidationFailed):
            self.adapter.render(self.ctx, config)

    def test_render_requires_host_and_host_key_when_enabled(self) -> None:
        for config in (
            {"peers": {"a": {"host": "10.8.0.12"}}},
            {"peers": {"a": {"hostKey": PUB_A}}},
        ):
            with self.assertRaises(ValidationFailed):
                self.adapter.render(self.ctx, config)

    def test_render_rejects_injection(self) -> None:
        for host in ("-oProxyCommand=evil", "10.8.0.12;rm -rf /", "10.8.0.12 -p 22", "10.8.0.12\nx"):
            with self.assertRaises(ValidationFailed, msg=host):
                self.adapter.render(self.ctx, {"peers": {"a": {"host": host, "hostKey": PUB_A}}})

    def test_render_rejects_bad_peer_id_and_host_key(self) -> None:
        for config in (
            {"peers": {"bad\nid": {"host": "10.8.0.12", "hostKey": PUB_A}}},
            {"peers": {"x" * 65: {"host": "10.8.0.12", "hostKey": PUB_A}}},
            {"peers": {"a": {"host": "10.8.0.12", "hostKey": "not-a-key"}}},
            {"peers": {"a": {"host": "10.8.0.12", "hostKey": PUB_A + "\n" + PUB_B}}},
        ):
            with self.assertRaises(ValidationFailed, msg=config):
                self.adapter.render(self.ctx, config)

    def test_plan_and_apply_write_known_hosts(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        plan = kernel.handle_action("host-ops", "plan", {"config": self.config("a", "b")})
        paths = {change["path"] for change in plan["changes"]}
        self.assertIn(self.adapter.known_hosts_path(self.ctx), paths)
        self.assertFalse(os.path.exists(self.adapter.known_hosts_path(self.ctx)))

        applied = kernel.handle_action(
            "host-ops",
            "apply",
            {"config": self.config("a", "b"), "idempotencyKey": "apply-1", "expectRev": 1},
        )
        self.assertTrue(applied["ok"])
        self.assertTrue(os.path.isfile(self.adapter.known_hosts_path(self.ctx)))
        self.assertEqual(file_mode(self.adapter.known_hosts_path(self.ctx)), 0o600)
        self.assertTrue(applied["result"]["cards"])

    def test_render_is_deterministic(self) -> None:
        first = self.adapter.render(self.ctx, self.config("a", "b"))[0].content
        second = self.adapter.render(self.ctx, self.config("b", "a"))[0].content
        self.assertEqual(first, second)


# ===========================================================================
# 适配器：install / uninstall / status
# ===========================================================================


class AdapterInstallTests(AdapterTestBase):
    def test_install_creates_key_and_script(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        started = kernel.handle_action(
            "host-ops",
            "install",
            {"config": self.config("a"), "idempotencyKey": "install-1"},
        )
        status = wait_task(kernel, started["taskId"])
        self.assertEqual(status["state"], "done", status)
        result = status["result"]
        self.assertTrue(result["ok"])
        self.assertIn("hubPublicKey", result)
        self.assertIn("hubKeyFingerprint", result)
        self.assertEqual(result["scriptVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        # 私钥不可返回
        self.assertNotIn("PRIVATE KEY", json.dumps(result))
        key_path = self.adapter.key_path(self.ctx)
        script_path = self.adapter.script_path(self.ctx)
        self.assertTrue(os.path.isfile(key_path))
        self.assertEqual(file_mode(key_path), 0o600)
        self.assertTrue(os.path.isfile(script_path))
        self.assertEqual(file_mode(script_path), 0o755)
        self.assertEqual(file_mode(os.path.dirname(script_path)), 0o700)
        self.assertEqual(result["keyCreated"], True)

    def test_install_is_idempotent(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        first = wait_task(kernel, kernel.handle_action("host-ops", "install", {"config": self.config("a"), "idempotencyKey": "i1"})["taskId"])
        second = wait_task(kernel, kernel.handle_action("host-ops", "install", {"config": self.config("a"), "idempotencyKey": "i2"})["taskId"])
        self.assertEqual(first["state"], "done")
        self.assertEqual(second["state"], "done")
        self.assertFalse(second["result"]["keyCreated"])
        self.assertFalse(second["result"]["scriptUpdated"])

    def test_install_ssh_keygen_failure(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        self.runner.fail(lambda cmd: cmd[0] == "ssh-keygen", rc=1, stderr="boom")
        started = kernel.handle_action("host-ops", "install", {"config": {}, "idempotencyKey": "install-fail"})
        status = wait_task(kernel, started["taskId"])
        self.assertEqual(status["state"], "error")
        self.assertIn("ssh-keygen", json.dumps(status, ensure_ascii=False))

    def test_uninstall_removes_local_files(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        wait_task(kernel, kernel.handle_action("host-ops", "install", {"config": {}, "idempotencyKey": "i"})["taskId"])
        self.apply_config(self.config("a"))
        for path in (self.adapter.key_path(self.ctx), self.adapter.public_key_path(self.ctx), self.adapter.script_path(self.ctx), self.adapter.known_hosts_path(self.ctx)):
            self.assertTrue(os.path.isfile(path), path)
        started = kernel.handle_action("host-ops", "uninstall", {"idempotencyKey": "u1", "purge": True})
        status = wait_task(kernel, started["taskId"])
        self.assertEqual(status["state"], "done")
        self.assertFalse(os.path.exists(self.adapter.script_path(self.ctx)))
        self.assertFalse(os.path.exists(self.adapter.key_path(self.ctx)))
        self.assertFalse(os.path.exists(self.adapter.public_key_path(self.ctx)))
        self.assertFalse(os.path.exists(self.adapter.known_hosts_path(self.ctx)))
        self.assertFalse(os.path.isdir(self.adapter.data_dir(self.ctx)))

    def test_build_script_is_self_contained_and_compiles(self) -> None:
        script = self.adapter.build_script()
        self.assertEqual(script, self.adapter.build_script())
        self.assertTrue(script.startswith("#!/usr/bin/env python3\n"))
        self.assertIn("def collect_ops(", script)
        self.assertIn("def main_cli(", script)
        self.assertNotIn("from __future__ import annotations\nfrom __future__", script)
        namespace = {"__name__": "khc-host-probe"}
        exec(compile(script, "khc-host", "exec"), namespace)
        self.assertTrue(callable(namespace["collect_ops"]))
        version = namespace["main"](["version"], "")
        self.assertTrue(version["ok"])
        self.assertEqual(version["v"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertNotIn(str(ADAPTERS_DIR), script)  # 不泄漏本机路径

    def test_status_before_and_after_install(self) -> None:
        status = self.adapter.status(self.ctx)
        self.assertFalse(status["installed"])
        self.assertFalse(status["keyPresent"])
        self.assertFalse(status["scriptPresent"])
        self.assertEqual(status["expectedVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        wait_task(kernel, kernel.handle_action("host-ops", "install", {"config": self.config("a", "b"), "idempotencyKey": "i"})["taskId"])
        self.apply_config(self.config("a", "b"))
        status = self.adapter.status(self.ctx)
        self.assertTrue(status["installed"])
        self.assertTrue(status["keyPresent"])
        self.assertTrue(status["scriptPresent"])
        self.assertEqual(status["hubKeyFingerprint"], fingerprint_of(PUB_A))
        self.assertEqual(status["peers"], {"total": 2, "enabled": 2})
        self.assertEqual(status["knownHosts"]["entries"], 2)
        self.assertEqual(status["hubWgIp"], "10.8.0.1")
        impact = next(item for item in status["modeImpact"] if item["target"] == "caddy")
        self.assertEqual(impact["blockers"], [])
        self.assertEqual(impact["summary"], ["2 台 Peer 的主机运维会失联"])

    def test_status_never_raises(self) -> None:
        with mock.patch.object(self.adapter, "_status", side_effect=RuntimeError("boom")):
            status = self.adapter.status(self.ctx)
        self.assertIn("error", status)

    def test_corrupt_state_does_not_break_status(self) -> None:
        atomic_write(self.paths.state_file, "{not-json", mode=0o600)
        status = self.adapter.status(self.ctx)
        self.assertFalse(status["installed"])
        self.assertEqual(status["peers"], {"total": 0, "enabled": 0})

    def test_status_reports_ssh_bruteforce_with_cache_and_graceful_fallback(self) -> None:
        journal_calls: list[list[str]] = []
        sample_lines = (
            [
                "error: kex_exchange_identification: read: Connection reset by peer",
                "Connection reset by 198.51.100.10 port 33442",
                "pam_unix(sshd:auth): authentication failure; logname= uid=0 rhost=203.0.113.5 user=admin",
                "Failed password for invalid user admin from 203.0.113.5 port 55221 ssh2",
            ]
            * 25
        )
        stdout_text = "\n".join(sample_lines) + "\n"

        def runner_warn(cmd, **_kwargs):
            journal_calls.append(list(cmd))
            return RunResult(cmd=list(cmd), rc=0, stdout=stdout_text, stderr="")

        adapter = HostOps()
        ctx_warn = Ctx(self.paths, command_runner=runner_warn)
        # host-ops 未安装时跳过 sshd 24h journal 扫描（#228/B9）；安装后才采集安全告警
        uninstalled = adapter.status(ctx_warn)
        self.assertFalse(uninstalled["installed"])
        self.assertEqual(uninstalled["problems"], [])
        self.assertEqual(len(journal_calls), 0)
        os.makedirs(adapter.data_dir(ctx_warn), exist_ok=True)
        atomic_write(adapter.key_path(ctx_warn), "DUMMY-KEY\n", mode=0o600)
        atomic_write(adapter.script_path(ctx_warn), "#!/usr/bin/env python3\n", mode=0o755)
        first = adapter.status(ctx_warn)
        second = adapter.status(ctx_warn)
        self.assertEqual(len(journal_calls), 1, "120s 缓存期内不应重复调 journalctl")
        self.assertEqual(first["problems"], second["problems"])
        self.assertEqual(len(first["problems"]), 1)
        problem = first["problems"][0]
        self.assertEqual(problem["code"], "ssh_bruteforce")
        self.assertEqual(problem["severity"], "warn")
        self.assertIn("50", problem["hint"])
        self.assertEqual(problem["evidence"]["level"], "warn")
        self.assertEqual(problem["evidence"]["total"], 50)
        self.assertEqual(problem["evidence"]["handshakeErrors"], 25)
        self.assertEqual(problem["evidence"]["authFailures"], 25)
        self.assertIn("198.51.100.10(25)", problem["evidence"]["topIps"])
        self.assertNotIn("admin", json.dumps(problem, ensure_ascii=False))

        # 缓存过期后重新采集并可命中 high 级别；失败时安全降级为空列表
        adapter._security_cache_at -= 121.0
        high_stdout = "\n".join(
            ["error: kex_exchange_identification: read: Connection reset by peer"] * 500
        )

        def runner_high(cmd, **_kwargs):
            journal_calls.append(list(cmd))
            return RunResult(cmd=list(cmd), rc=0, stdout=high_stdout, stderr="")

        high_status = adapter.status(Ctx(self.paths, command_runner=runner_high))
        self.assertEqual(len(journal_calls), 2)
        self.assertIn("高风险", high_status["problems"][0]["title"])
        self.assertEqual(high_status["problems"][0]["evidence"]["level"], "high")

        adapter2 = HostOps()

        def runner_fail(cmd, **_kwargs):
            return RunResult(cmd=list(cmd), rc=1, stdout="", stderr="No journal")

        failed_status = adapter2.status(Ctx(self.paths, command_runner=runner_fail))
        self.assertEqual(failed_status["problems"], [])


# ===========================================================================
# 适配器：hub_pubkey / probe
# ===========================================================================


class AdapterKeyAndProbeTests(AdapterTestBase):
    def test_hub_pubkey_generates_missing_key(self) -> None:
        result = self.adapter.action_hub_pubkey(self.ctx, {"config": self.config("a")})
        self.assertTrue(result["ok"])
        self.assertTrue(result["created"])
        self.assertEqual(result["publicKey"].split()[0], "ssh-ed25519")
        self.assertTrue(result["fingerprint"].startswith("SHA256:"))
        self.assertIn("khc-hub", result["comment"])
        self.assertNotIn("PRIVATE", json.dumps(result))
        self.assertEqual(len(self.runner.key_writes), 1)

    def test_hub_pubkey_reuses_existing_key(self) -> None:
        first = self.adapter.action_hub_pubkey(self.ctx, {"config": self.config("a")})
        second = self.adapter.action_hub_pubkey(self.ctx, {"config": self.config("a")})
        self.assertTrue(first["created"])
        self.assertFalse(second["created"])
        self.assertEqual(first["publicKey"], second["publicKey"])
        self.assertEqual(len(self.runner.key_writes), 1)

    def test_hub_pubkey_derives_missing_pub_file(self) -> None:
        self.adapter.action_hub_pubkey(self.ctx, {"config": {}})
        os.unlink(self.adapter.public_key_path(self.ctx))
        result = self.adapter.action_hub_pubkey(self.ctx, {"config": {}})
        self.assertTrue(result["ok"], result)
        self.assertTrue(any(cmd[:2] == ["ssh-keygen", "-y"] for cmd in self.runner.calls))
        self.assertTrue(os.path.isfile(self.adapter.public_key_path(self.ctx)))

    def test_hub_pubkey_ssh_keygen_failure(self) -> None:
        self.runner.fail(lambda cmd: cmd[0] == "ssh-keygen", rc=1, stderr="nope")
        result = self.adapter.action_hub_pubkey(self.ctx, {"config": {}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_SCRIPT_MISSING")

    def test_probe_by_peer_id(self) -> None:
        self.runner.scan_stdout = f"# host\n10.8.0.13 {PUB_B}\n"
        result = self.adapter.action_probe(self.ctx, {"config": self.config("b"), "params": {"peerId": "b"}})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["host"], "10.8.0.13")
        self.assertEqual(result["port"], 2222)
        self.assertEqual(len(result["keys"]), 1)
        self.assertTrue(result["keys"][0]["fingerprint"].startswith("SHA256:"))
        # UI normalizeProbe 直接读取顶层三字段
        self.assertEqual(result["hostKey"].split()[:2], PUB_B.split()[:2])
        self.assertEqual(result["fingerprint"], fingerprint_of(PUB_B))
        self.assertEqual(result["algorithm"], "ssh-ed25519")
        self.assertTrue(result["matches"])
        self.assertFalse(result["changed"])
        argv = self.runner.commands("ssh-keyscan")[0]
        self.assertEqual(argv[:5], ["ssh-keyscan", "-T", "4", "-p", "2222"])

    def test_probe_changed_host_key(self) -> None:
        self.runner.scan_stdout = f"10.8.0.12 {PUB_B}\n"
        result = self.adapter.action_probe(self.ctx, {"config": self.config("a"), "params": {"peerId": "a"}})
        self.assertTrue(result["ok"])
        self.assertFalse(result["matches"])
        self.assertTrue(result["changed"])
        self.assertEqual(result["configuredFingerprint"], fingerprint_of(PUB_A))

    def test_probe_by_host(self) -> None:
        self.runner.scan_stdout = f"10.9.9.9 {PUB_A}\n"
        result = self.adapter.action_probe(self.ctx, {"config": {}, "params": {"host": "10.9.9.9", "port": 2222}})
        self.assertTrue(result["ok"])
        self.assertEqual(result["port"], 2222)
        self.assertIsNone(result["matches"])

    def test_probe_does_not_accept_or_write(self) -> None:
        self.runner.scan_stdout = f"10.8.0.12 {PUB_A}\n"
        before = set(os.listdir(self.adapter.data_dir(self.ctx))) if os.path.isdir(self.adapter.data_dir(self.ctx)) else set()
        result = self.adapter.action_probe(self.ctx, {"config": self.config("a"), "params": {"peerId": "a"}})
        self.assertTrue(result["ok"])
        after = set(os.listdir(self.adapter.data_dir(self.ctx))) if os.path.isdir(self.adapter.data_dir(self.ctx)) else set()
        self.assertEqual(before, after)
        self.assertFalse(os.path.exists(self.adapter.known_hosts_path(self.ctx)))

    def test_probe_timeout_and_denied(self) -> None:
        self.runner.scan_rc = 1
        self.runner.scan_stderr = "connect: Connection refused"
        result = self.adapter.action_probe(self.ctx, {"config": {}, "params": {"host": "10.0.0.1"}})
        self.assertEqual(result["error"]["code"], "E_SSH_TIMEOUT")
        self.runner.scan_stderr = "Permission denied (publickey)"
        result = self.adapter.action_probe(self.ctx, {"config": {}, "params": {"host": "10.0.0.1"}})
        self.assertEqual(result["error"]["code"], "E_SSH_DENIED")

    def test_probe_invalid_params(self) -> None:
        for params in ({}, {"host": "-oProxyCommand=evil"}, {"host": "10.0.0.1", "port": 0}, {"peerId": "missing"}):
            result = self.adapter.action_probe(self.ctx, {"config": self.config("a"), "params": params})
            self.assertFalse(result["ok"], params)
            self.assertIn(result["error"]["code"], ("E_BAD_REQUEST", "E_NOT_ONBOARDED"), params)

    def test_probe_verify_succeeds_and_prefers_ed25519(self) -> None:
        self.adapter._ensure_keypair(self.ctx, "hub1")
        rsa_key = "ssh-rsa " + base64.b64encode(b"rsa-host-key-dummy").decode("ascii")
        self.runner.scan_stdout = f"10.8.0.12 {rsa_key}\n10.8.0.12 {PUB_B}\n"
        self.runner.peer_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"v": HOST_SCRIPT.SCRIPT_VERSION}}
        result = self.adapter.action_probe(
            self.ctx,
            {"config": {}, "params": {"host": "10.8.0.12", "port": 22, "verify": True, "user": "khcops"}},
        )
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["verified"], result)
        self.assertIsNone(result["verifyError"])
        self.assertEqual(result["scriptVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(result["algorithm"], "ssh-ed25519")
        ssh_cmds = self.runner.commands("ssh")
        self.assertEqual(len(ssh_cmds), 1)
        self.assertEqual(ssh_cmds[0][-2:], ["khcops@10.8.0.12", "version"])
        self.assertFalse(os.path.exists(self.adapter.known_hosts_path(self.ctx)))

    def test_probe_verify_reports_ssh_or_script_failure_without_failing_probe(self) -> None:
        self.adapter._ensure_keypair(self.ctx, "hub1")
        self.runner.scan_stdout = f"10.8.0.12 {PUB_A}\n"
        self.runner.fail(lambda cmd: cmd[0] == "ssh", rc=255, stderr="Permission denied (publickey).")
        result = self.adapter.action_probe(
            self.ctx,
            {"config": {}, "params": {"host": "10.8.0.12", "verify": True}},
        )
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["verified"])
        self.assertEqual(result["verifyError"]["code"], "E_SSH_DENIED")

    def test_probe_verify_requires_hub_keypair(self) -> None:
        self.runner.scan_stdout = f"10.8.0.12 {PUB_A}\n"
        result = self.adapter.action_probe(
            self.ctx,
            {"config": {}, "params": {"host": "10.8.0.12", "verify": True}},
        )
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["verified"])
        self.assertEqual(result["verifyError"]["code"], "E_SSH_DENIED")


# ===========================================================================
# 适配器：onboard
# ===========================================================================


class AdapterOnboardTests(AdapterTestBase):
    def _decode_blocks(self, command: str) -> list[str]:
        import re as _re

        blocks: list[str] = []
        for match in _re.finditer(r'<<"(KHC_SCRIPT|KHC_CONFIG)"[^\n]*\n(.*?)\n\1', command, _re.S):
            raw = base64.b64decode(match.group(2).replace("\n", ""))
            # 脚本体是 gzip（MAX_ARG_STRLEN 限制），配置是明文
            if raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            blocks.append(raw.decode("utf-8"))
        return blocks

    def test_onboard_command_is_self_contained(self) -> None:
        config = self.config("a")
        result = self.onboard(config, {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["installCommand"].startswith("sudo bash -c '"))
        self.assertIn("restrict,command=", result["installCommand"])
        self.assertIn('from="10.8.0.1"', result["installCommand"])
        self.assertIn(result["publicKey"], result["installCommand"])
        self.assertIn("/usr/local/sbin/khc-host", result["installCommand"])
        self.assertIn("NOPASSWD: /usr/local/sbin/khc-host", result["installCommand"])
        self.assertIn("env_keep", result["installCommand"])
        self.assertIn("SSH_ORIGINAL_COMMAND", result["installCommand"])
        self.assertIn("--user-group", result["installCommand"])
        self.assertIn("grep -qF", result["installCommand"])
        self.assertIn("visudo -cf", result["installCommand"])
        self.assertIn("khcops", result["installCommand"])
        self.assertNotIn("curl ", result["installCommand"])
        self.assertNotIn("wget ", result["installCommand"])
        self.assertNotIn("PRIVATE KEY", result["installCommand"])
        self.assertEqual(result["scriptVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(result["expectedVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(result["hubWgIp"], "10.8.0.1")
        # 内联脚本可解码且与 build_script 一致
        decoded = self._decode_blocks(result["installCommand"])
        self.assertEqual(decoded[0], self.adapter.build_script())
        self.assertIn("hubWgIp", decoded[1])
        self.assertIn("hubKeyFingerprint", decoded[1])
        self.assertIn("khcops", decoded[1])
        # 外层单引号成对，内容不含裸单引号
        body = result["installCommand"][len("sudo bash -c '") : -1]
        self.assertNotIn("'", body)

    def test_onboard_command_fits_single_argv(self) -> None:
        """接入命令是单条 shell 命令 = 一个 argv 元素，必须小于内核 MAX_ARG_STRLEN（128 KiB）。"""

        result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        size = len(result["installCommand"].encode("utf-8"))
        self.assertLess(size, 131072, f"接入命令 {size} 字节会触发 Argument list too long")
        self.assertLess(size, ADAPTER_MODULE.MAX_COMMAND_BYTES)
        # 脚本体走 gzip，配置仍是明文 base64
        self.assertIn('| gzip -dc > /usr/local/sbin/khc-host', result["installCommand"])
        self.assertEqual(self._decode_blocks(result["installCommand"])[0], self.adapter.build_script())

    def test_onboard_rejects_command_over_argv_limit(self) -> None:
        # 不可压缩的高熵内容：gzip 也救不回来，必须显式报错而不是给一条必然失败的命令
        with mock.patch.object(self.adapter, "build_script", return_value=os.urandom(160000).hex()):
            result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_COMMAND_TOO_LONG")

    def test_onboard_uses_first_time_params(self) -> None:
        result = self.onboard({"hubWgIp": "10.8.0.1", "hubId": ""}, {"host": "10.8.0.99", "user": "khcops"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["host"], "10.8.0.99")
        self.assertEqual(result["user"], "khcops")
        self.assertIsNone(result["peerId"])

    def test_onboard_uses_wireguard_hub_ip_when_missing(self) -> None:
        atomic_write(
            self.paths.state_file,
            json.dumps({"apps": {"wireguard": {"config": {"interface": {"address": "10.8.0.1/24"}}}}}),
            mode=0o600,
        )
        result = self.onboard({"peers": {}, "hubId": "h1"}, {"host": "10.8.0.12"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["hubWgIp"], "10.8.0.1")
        self.assertIn('from="10.8.0.1"', result["installCommand"])

    def test_onboard_requires_hub_wg_ip(self) -> None:
        result = self.onboard({"peers": {}}, {"host": "10.8.0.99"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        self.assertIn("hubWgIp", result["error"]["message"])

    def test_uninstall_command_cleans_everything(self) -> None:
        result = self.onboard(self.config("a"), {"peerId": "a"})
        command = result["uninstallCommand"]
        for needle in (
            "sed -i",
            "/usr/local/sbin/khc-host",
            "/etc/khc-host/config.json",
            "/etc/sudoers.d/khc-host",
            "/etc/systemd/system/khc-fw.service",
            "khc-fw.service",
            "nft delete table inet khc_fw",
            "userdel -r khcops",
        ):
            self.assertIn(needle, command, needle)
        self.assertTrue(command.startswith("sudo bash -c '"))
        body = command[len("sudo bash -c '") : -1]
        self.assertNotIn("'", body)

    def test_onboard_unknown_peer_id(self) -> None:
        result = self.onboard(self.config("a"), {"peerId": "missing"})
        self.assertEqual(result["error"]["code"], "E_NOT_ONBOARDED")

    def test_onboard_disabled_peer(self) -> None:
        config = self.config("a")
        config["peers"]["a"]["enabled"] = False
        result = self.onboard(config, {"peerId": "a"})
        self.assertEqual(result["error"]["code"], "E_NOT_ONBOARDED")

    def test_onboard_invalid_user(self) -> None:
        result = self.onboard(self.config("a"), {"peerId": "a", "user": "Root User"})
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

    def test_onboard_with_static_script_url_is_compact_and_valid_bash(self) -> None:
        script_bytes = self.adapter.build_script().encode("utf-8")
        digest = hashlib.sha256(script_bytes).hexdigest()
        url = "https://panel.example.com/agent/khc-host-1.11.0"
        result = self.onboard(
            self.config("a"),
            {"peerId": "a", "scriptUrl": url, "scriptSha256": digest},
        )
        self.assertTrue(result["ok"], result)
        cmd = result["installCommand"]
        self.assertLess(len(cmd.encode("utf-8")), 3072)
        self.assertIn(f'curl -fsSL "{url}" -o "$tmp_script"', cmd)
        self.assertIn("sha256sum -c -", cmd)
        self.assertIn(digest, cmd)
        self.assertNotIn("KHC_SCRIPT", cmd)
        body = self._inner_script(cmd)
        self.assertNotIn("'", body)
        for field in ("installScript", "uninstallScript"):
            raw = result[field]
            self.assertTrue(raw.startswith("#!/usr/bin/env bash\n"), field)
            proc = subprocess.run(["bash", "-n"], input=raw, capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_onboard_fallback_also_returns_bash_valid_scripts(self) -> None:
        result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        for field in ("installScript", "uninstallScript"):
            raw = result[field]
            self.assertTrue(raw.startswith("#!/usr/bin/env bash\n"), field)
            proc = subprocess.run(["bash", "-n"], input=raw, capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_onboard_rejects_invalid_script_url_or_sha_mismatch(self) -> None:
        digest = hashlib.sha256(self.adapter.build_script().encode("utf-8")).hexdigest()
        bad_url = self.onboard(
            self.config("a"),
            {"peerId": "a", "scriptUrl": "http://evil.example.com/khc-host", "scriptSha256": digest},
        )
        self.assertFalse(bad_url["ok"])
        self.assertEqual(bad_url["error"]["code"], "E_BAD_REQUEST")

        bad_sha = self.onboard(
            self.config("a"),
            {
                "peerId": "a",
                "scriptUrl": "https://panel.example.com/agent/khc-host-1.11.0",
                "scriptSha256": "0" * 64,
            },
        )
        self.assertFalse(bad_sha["ok"])
        self.assertEqual(bad_sha["error"]["code"], "E_BAD_REQUEST")

        partial = self.onboard(
            self.config("a"),
            {"peerId": "a", "scriptUrl": "https://panel.example.com/agent/khc-host-1.11.0"},
        )
        self.assertFalse(partial["ok"])
        self.assertEqual(partial["error"]["code"], "E_BAD_REQUEST")

    # -- 批次 S（缺陷 2）：shell 记录 / 恢复 / userdel 分支 ---------------------

    @staticmethod
    def _inner_script(command: str) -> str:
        assert command.startswith("sudo bash -c '") and command.endswith("'"), command[:40]
        return command[len("sudo bash -c '") : -1]

    def test_install_command_preflights_python3(self) -> None:
        """接入命令必须在投递脚本前检查 python3。

        khc-host 是 Python 脚本；缺 python3 时命令会“成功”装完，之后每次
        ssh 调用都失败在 `env: 'python3': No such file`，且被误判成脚本缺失。
        """

        result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        body = self._inner_script(result["installCommand"])
        self.assertIn("command -v python3", body)
        # 必须在投递脚本之前拦下，避免留下一份永远跑不起来的 khc-host
        self.assertLess(body.index("command -v python3"), body.index("KHC_SCRIPT"))
        # 拦下时要给出可执行的自救指引，且非 0 退出
        guard = body.split("command -v python3", 1)[1].split("install -d", 1)[0]
        self.assertIn("apt-get install", guard)
        self.assertIn("exit 90", guard)
        syntax = subprocess.run(["bash", "-n"], input=body, capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

    def test_install_command_records_original_shell(self) -> None:
        """onboard 脚本：改 shell 前把原值记到 /etc/khc-host/original-shell。"""

        result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        body = self._inner_script(result["installCommand"])
        # 先建目录再记录（顺序保证 original-shell 可写）
        self.assertLess(body.index("install -d -m 0755 /etc/khc-host"), body.index("original-shell"))
        # 既有用户：记录 getent 取到的原 shell；已存在记录不覆盖（幂等）
        self.assertIn('if ! grep -q "^khcops:" /etc/khc-host/original-shell', body)
        self.assertIn('printf "%s:%s\\n" "khcops" "$(getent passwd khcops | cut -d: -f7)"', body)
        # 新建用户：打 __created__ 标记（卸载时才 userdel）
        self.assertIn('printf "%s:__created__\\n" "khcops"', body)
        self.assertIn("useradd --system --create-home --user-group --shell /bin/sh khcops", body)
        self.assertIn("usermod -s /bin/sh khcops", body)
        # 脚本整体语法必须合法（bash -n）
        syntax = subprocess.run(["bash", "-n"], input=body, capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

    def test_uninstall_command_restores_shell_and_branches_userdel(self) -> None:
        """卸载脚本：既有用户恢复原 shell 不 userdel；__created__ 用户才 userdel -r。"""

        result = self.onboard(self.config("a"), {"peerId": "a"})
        self.assertTrue(result["ok"], result)
        body = self._inner_script(result["uninstallCommand"])
        # 记录读取 + 两个分支
        self.assertIn('orig_shell="$(grep "^khcops:" /etc/khc-host/original-shell', body)
        self.assertIn('if [ "$orig_shell" = "__created__" ]; then', body)
        created_idx = body.index('if [ "$orig_shell" = "__created__" ]; then')
        userdel_idx = body.index("userdel -r khcops")
        restore_idx = body.index('elif [ -n "$orig_shell" ]; then')
        self.assertLess(created_idx, userdel_idx, "userdel 必须只在 __created__ 分支内")
        self.assertLess(created_idx, restore_idx)
        self.assertIn('usermod -s "$orig_shell" khcops', body)
        self.assertIn("rm -f /etc/khc-host/original-shell", body)
        # 分支外不允许出现无条件 userdel
        self.assertEqual(body.count("userdel"), 1)
        syntax = subprocess.run(["bash", "-n"], input=body, capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)


# ===========================================================================
# 适配器：call（self / peer、SSH 参数、错误映射、上限）
# ===========================================================================


class AdapterCallTests(AdapterTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.config_data = self.config("a", "b")
        self.apply_config(self.config_data)

    def call(self, params: dict) -> dict:
        return self.adapter.action_call(self.ctx, {"config": self.config_data, "params": params})

    def test_call_self_runs_local_script(self) -> None:
        """self 走进程内执行（U4）：结果与子进程一致，但不再起解释器。

        每次 `python3 khc-host` 要 83-185ms，进程内只要 0.035ms。
        这里验证「不起子进程」且「参数照旧经 stdin 传」。
        """

        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"hostname": "hub"}}
        result = self.call({"target": "self", "verb": "status", "params": {}})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["data"], {"hostname": "hub"})
        self.assertEqual(result["v"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertFalse(result["updateRequired"])
        # Hub self 写/假 runner 通道走子进程隔离模式 (-I -S) 执行本地 khc-host（优先预编译 .pyc）
        py_bin = os.path.basename(sys.executable)
        py_calls = self.runner.commands(py_bin)
        self.assertEqual(len(py_calls), 1)
        self.assertEqual(py_calls[0][1:3], ["-I", "-S"])
        self.assertTrue(str(py_calls[0][3]).endswith(("khc-host", "khc-host.pyc")))
        self.assertEqual(py_calls[0][4], "status")
        self.assertEqual(json.loads(self.runner.last_input()), {})

    def test_call_self_generates_missing_script(self) -> None:
        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {}}
        self.assertFalse(os.path.exists(self.adapter.script_path(self.ctx)))
        result = self.call({"target": "self", "verb": "version", "params": {}})
        self.assertTrue(result["ok"])
        self.assertTrue(os.path.isfile(self.adapter.script_path(self.ctx)))
        self.assertEqual(file_mode(self.adapter.script_path(self.ctx)), 0o755)

    def test_call_peer_uses_fixed_ssh_arguments(self) -> None:
        result = self.call({"target": "a", "verb": "status", "params": {"x": 1}})
        self.assertTrue(result["ok"], result)
        ssh_calls = self.runner.commands("ssh")
        self.assertEqual(len(ssh_calls), 1)
        argv = ssh_calls[0]
        expected = [
            "ssh",
            "-o",
            "ControlMaster=auto",
            "-o",
            f"ControlPath={os.path.join(self.ctx.data, 'ssh', 'cm-%C')}",
            "-o",
            "ControlPersist=60",
            "-i",
            self.adapter.key_path(self.ctx),
            "-p",
            "22",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            f"UserKnownHostsFile={self.adapter.known_hosts_path(self.ctx)}",
            "-o",
            "ConnectTimeout=4",
            "-o",
            "ServerAliveInterval=2",
            "-o",
            "ServerAliveCountMax=1",
            "-T",
            "khcops@10.8.0.12",
            "status",
        ]
        self.assertEqual(argv, expected)
        self.assertEqual(json.loads(self.runner.last_input()), {"x": 1})
        self.assertEqual(result["target"], "a")
        self.assertEqual(result["verb"], "status")
        self.assertFalse(result["write"])

    def test_call_peer_port_and_known_hosts(self) -> None:
        self.call({"target": "b", "verb": "version", "params": {}})
        argv = self.runner.commands("ssh")[0]
        self.assertEqual(argv[argv.index("-p") + 1], "2222")
        self.assertIn("[10.8.0.13]:2222", read_text(self.adapter.known_hosts_path(self.ctx)) or "")

    def test_call_rejects_unknown_verb_without_running(self) -> None:
        before = len(self.runner.calls)
        result = self.call({"target": "self", "verb": "rm -rf /", "params": {}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        self.assertEqual(len(self.runner.calls), before)

    def test_call_rejects_injection_attempts(self) -> None:
        attempts = (
            {"target": "a; rm -rf /", "verb": "status"},
            {"target": "-oProxyCommand=evil", "verb": "status"},
            {"target": "a", "verb": "status --format=json"},
            {"target": "a", "verb": "status", "params": "not-an-object"},
        )
        before = len(self.runner.calls)
        for params in attempts:
            result = self.call(params)
            self.assertFalse(result["ok"], params)
            self.assertIn(result["error"]["code"], ("E_BAD_REQUEST", "E_NOT_ONBOARDED"), params)
        self.assertEqual(len(self.runner.calls), before)

    def test_call_unknown_or_disabled_peer(self) -> None:
        result = self.call({"target": "missing", "verb": "status", "params": {}})
        self.assertEqual(result["error"]["code"], "E_NOT_ONBOARDED")
        config = self.config("a")
        config["peers"]["a"]["enabled"] = False
        result = self.adapter.action_call(self.ctx, {"config": config, "params": {"target": "a", "verb": "status", "params": {}}})
        self.assertEqual(result["error"]["code"], "E_NOT_ONBOARDED")

    def test_call_peer_requires_known_hosts(self) -> None:
        os.unlink(self.adapter.known_hosts_path(self.ctx))
        result = self.call({"target": "a", "verb": "status", "params": {}})
        self.assertEqual(result["error"]["code"], "E_NOT_ONBOARDED")
        self.assertEqual(self.runner.commands("ssh"), [])

    def test_call_params_size_limit(self) -> None:
        result = self.call({"target": "self", "verb": "status", "params": {"pad": "x" * (70 * 1024)}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        self.assertEqual(self.runner.commands("ssh"), [])

    def test_call_output_size_limit(self) -> None:
        self.runner.ssh_result = RunResult(cmd=["ssh"], rc=0, stdout='{"ok":true,"v":"1.0.0","data":"' + "x" * (1024 * 1024 + 10) + '"}')
        result = self.call({"target": "a", "verb": "status", "params": {}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        self.assertIn("上限", result["error"]["message"])

    def test_call_error_mapping(self) -> None:
        cases = (
            (RunResult(cmd=["ssh"], rc=124, stdout="", stderr=""), "E_SSH_TIMEOUT"),
            (RunResult(cmd=["ssh"], rc=255, stdout="", stderr="Host key verification failed."), "E_HOSTKEY_CHANGED"),
            (RunResult(cmd=["ssh"], rc=255, stdout="", stderr="Permission denied (publickey)."), "E_SSH_DENIED"),
            (RunResult(cmd=["ssh"], rc=255, stdout="", stderr="connect: Connection refused"), "E_SSH_TIMEOUT"),
            (RunResult(cmd=["ssh"], rc=127, stdout="", stderr=""), "E_SCRIPT_MISSING"),
            (
                RunResult(
                    cmd=["ssh"],
                    rc=127,
                    stdout="",
                    stderr="/usr/bin/env: 'python3': No such file or directory",
                ),
                "E_RUNTIME_MISSING",
            ),
            (RunResult(cmd=["ssh"], rc=0, stdout="not json", stderr=""), "E_BAD_REQUEST"),
        )
        for result_obj, code in cases:
            self.runner.ssh_result = result_obj
            result = self.call({"target": "a", "verb": "status", "params": {}})
            self.assertFalse(result["ok"], result_obj)
            self.assertEqual(result["error"]["code"], code, result_obj)
            self.assertIn("target", result)

    def test_call_script_error_passthrough(self) -> None:
        # §3.5 后 Peer 不再允许 keys.remove（高危写动词），改用允许的重启类写动词
        # 承载"脚本业务错误透传 + write 标记"这一原本的测试意图。
        self.runner.ssh_result = RunResult(
            cmd=["ssh"],
            rc=0,
            stdout=json.dumps({"ok": False, "v": HOST_SCRIPT.SCRIPT_VERSION, "error": {"code": "E_PROTECTED", "message": "服务受保护，不允许从面板操作"}}),
        )
        result = self.call({"target": "a", "verb": "svc.restart", "params": {"unit": "ssh.service"}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")
        self.assertEqual(result["error"]["message"], "服务受保护，不允许从面板操作")
        self.assertTrue(result["write"])

    def test_call_old_script_returns_script_old(self) -> None:
        self.runner.ssh_result = RunResult(
            cmd=["ssh"],
            rc=0,
            stdout=json.dumps({"ok": True, "v": "0.9.0", "data": {}}),
        )
        result = self.call({"target": "a", "verb": "status", "params": {}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_SCRIPT_OLD")
        self.assertTrue(result["updateRequired"])
        self.assertEqual(result["scriptVersion"], "0.9.0")
        self.assertEqual(result["expectedVersion"], HOST_SCRIPT.SCRIPT_VERSION)

    def test_call_missing_script_version_is_script_old(self) -> None:
        self.runner.ssh_result = RunResult(
            cmd=["ssh"],
            rc=0,
            stdout=json.dumps({"ok": True, "data": {}}),
        )
        result = self.call({"target": "a", "verb": "status", "params": {}})
        self.assertEqual(result["error"]["code"], "E_SCRIPT_OLD")

    def test_call_audit_summary(self) -> None:
        # §3.5：keys.add 已被 Peer 拒绝，改用允许的重启类写动词验证 audit/write 摘要。
        self.call({"target": "a", "verb": "svc.restart", "params": {"unit": "demo.service", "note": "x"}})
        result = self.call({"target": "a", "verb": "svc.restart", "params": {"unit": "demo.service"}})
        audit = result["audit"]
        self.assertEqual(audit["target"], "a")
        self.assertEqual(audit["verb"], "svc.restart")
        self.assertTrue(audit["write"])
        self.assertIn("unit", audit["paramKeys"])
        self.assertGreater(audit["paramsBytes"], 0)

    def test_call_write_flag_per_verb(self) -> None:
        self.runner.ssh_result = RunResult(cmd=["ssh"], rc=0, stdout=json.dumps({"ok": True, "v": "1.0.0", "data": {}}))
        read_result = self.call({"target": "a", "verb": "processes", "params": {}})
        # §3.5：fw.confirm 已被 Peer 拒绝，改用允许的重启类写动词验证 write 标记。
        write_result = self.call({"target": "a", "verb": "svc.restart", "params": {"unit": "demo.service"}})
        self.assertFalse(read_result["write"])
        self.assertTrue(write_result["write"])

    def test_kernel_action_call_requires_idempotency_key(self) -> None:
        """写动词必须带 key；只读动词不需要（不再抢写锁，见 is_write 测试）。"""

        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        with self.assertRaises(BadRequest):
            kernel.handle_action(
                "host-ops",
                "call",
                {
                    "config": self.config_data,
                    "params": {"target": "self", "verb": "svc.restart", "params": {"unit": "demo.service"}},
                },
            )
        result = kernel.handle_action(
            "host-ops",
            "call",
            {
                "config": self.config_data,
                "params": {"target": "self", "verb": "svc.restart", "params": {"unit": "demo.service"}},
                "idempotencyKey": "call-1",
            },
        )
        self.assertTrue(result["ok"])

    def test_read_actions_need_no_idempotency_key(self) -> None:
        kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        self.runner.scan_stdout = f"10.8.0.12 {PUB_A}\n"
        for action in ("hub_pubkey", "probe", "onboard"):
            body = {"config": self.config_data, "params": {"peerId": "a"}}
            result = kernel.handle_action("host-ops", action, body)
            self.assertTrue(result["ok"], (action, result))

    # -- §3.5 能力收窄 -----------------------------------------------------
    def test_peer_high_risk_write_verbs_rejected(self) -> None:
        """Peer（target != self）拒绝 cron.*/fw.*/cleanup 等高危写动词（keys.* 已于 2026-11-30 放行）。"""
        before = len(self.runner.calls)
        for verb in ("cron.set", "fw.apply", "fw.confirm", "cleanup", "svc.disable", "svc.enable"):
            result = self.call({"target": "a", "verb": verb, "params": {}})
            self.assertFalse(result["ok"], verb)
            self.assertEqual(result["error"]["code"], "E_PEER_FORBIDDEN", verb)
            self.assertIn("Peer", result["error"]["message"], verb)
            self.assertEqual(result["verb"], verb, verb)
        self.assertEqual(len(self.runner.calls), before)  # 未发起任何 SSH/本地命令

    def test_peer_readonly_and_restart_verbs_allowed(self) -> None:
        """只读查询动词 + 重启类（svc.restart）不受收窄影响。"""
        allowed = (
            "version", "status", "snapshot", "processes", "net.listen", "fw.show",
            "keys.list", "svc.list", "svc.logs", "cron.list", "svc.restart",
            "logs.errors", "tune.status", "keys.add", "keys.remove",
            "tune.journal-vacuum", "tune.apt-clean", "tune.bbr",
        )
        for verb in allowed:
            result = self.call({"target": "a", "verb": verb, "params": {}})
            self.assertTrue(result["ok"], (verb, result))
        self.assertEqual(len(self.runner.commands("ssh")), len(allowed))

    def test_self_keeps_high_risk_write_verbs(self) -> None:
        """Hub self 保持原有全部能力，高危写动词仍可用。"""
        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {}}
        for verb in ("keys.add", "keys.remove", "cron.set", "fw.apply", "fw.confirm", "cleanup"):
            result = self.call({"target": "self", "verb": verb, "params": {}})
            self.assertTrue(result["ok"], (verb, result))
            self.assertEqual(result["verb"], verb, verb)

    def test_call_task_peer_high_risk_rejected(self) -> None:
        """call_task 与 call 共用 dispatch，异步入口同样收窄。"""
        result = self.adapter.action_call_task(
            self.ctx,
            {"config": self.config_data, "params": {"target": "a", "verb": "fw.apply", "params": {}}},
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PEER_FORBIDDEN")

    def test_peer_long_task_verbs_use_task_timeout_over_ssh(self) -> None:
        """2026-11-30：Peer 放行 tune.* 后，SSH 路径必须用长任务超时，而不是 6 秒短超时。

        否则 tune.swap 在 Peer 上 6 秒就被杀掉 ssh，远端脚本随 SIGHUP 中断在半途
        （已 swapon 未写 fstab 等半成品）。只读动词仍走短超时，坏连接要快速失败。
        """

        seen: list[tuple[str, float | None]] = []
        original = AdapterRunner.__call__

        def recording(runner, cmd, **kwargs):  # type: ignore[no-untyped-def]
            if os.path.basename(str(cmd[0])) == "ssh":
                seen.append((str(cmd[-1]), kwargs.get("timeout")))
            return original(runner, cmd, **kwargs)

        with mock.patch.object(AdapterRunner, "__call__", recording):
            for verb, params in (
                ("tune.swap", {"action": "create", "sizeGb": 2}),
                ("tune.journal-vacuum", {"maxSizeMb": 100, "vacuumDays": 2}),
                ("tune.apt-clean", {}),
            ):
                result = self.adapter.action_call_task(
                    self.ctx,
                    {"config": self.config_data, "params": {"target": "a", "verb": verb, "params": params}},
                )
                self.assertTrue(result["ok"], (verb, result))
            self.assertTrue(self.call({"target": "a", "verb": "svc.list", "params": {}})["ok"])

        timeouts = dict(seen)
        self.assertEqual(timeouts["tune.swap"], ADAPTER_MODULE._VERB_TASK_TIMEOUTS["tune.swap"])
        self.assertEqual(timeouts["tune.journal-vacuum"], ADAPTER_MODULE.TASK_TIMEOUT)
        self.assertEqual(timeouts["tune.apt-clean"], ADAPTER_MODULE.TASK_TIMEOUT)
        self.assertEqual(timeouts["svc.list"], ADAPTER_MODULE.SSH_TIMEOUT)
        # 脚本侧单步超时之和（dd 4G ≈ 341s + 其余步骤）须落在 Peer SSH 预算内
        self.assertGreaterEqual(
            ADAPTER_MODULE._VERB_TASK_TIMEOUTS["tune.swap"],
            HOST_SCRIPT._swap_dd_timeout(4 * 1024) + 60 + 15 + 30 + 60 + 20 + 10,
        )

    def test_peer_forbidden_reset_failed(self) -> None:
        """N-2：`svc.reset-failed` 只对 Hub 自身开放。

        Peer 上的 Host-Ops 脚本由 Hub 远程更新不了（见 khc_host.py 文件头），
        给 Peer 下发一个它可能不认识的动词只会报 E_UNKNOWN_VERB，不如在 Hub 侧就拒绝，
        文案也能说清「Peer 脚本需更新」。
        """
        self.assertNotIn("svc.reset-failed", PEER_SAFE_WRITE_VERBS)
        result = self.call({"target": "a", "verb": "svc.reset-failed", "params": {"unit": "demo.service"}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PEER_FORBIDDEN")

    def test_peer_still_allows_restart(self) -> None:
        """对照组：svc.restart 仍是 Peer 允许的写动词，别把这条也一起收掉了。"""
        self.assertIn("svc.restart", PEER_SAFE_WRITE_VERBS)


# ===========================================================================
# 动作：call_task（#17 异步任务模式）
# ===========================================================================


class AdapterCallTaskMetadataTests(AdapterTestBase):
    def test_call_task_metadata(self) -> None:
        metadata = self.adapter.action_metadata()
        self.assertIn("call_task", metadata)
        spec = metadata["call_task"]
        self.assertEqual(spec["mode"], "task")
        self.assertTrue(spec["write"])
        self.assertTrue(spec["description"])
        self.assertIn("install_nftables", metadata)
        self.assertEqual(metadata["install_nftables"]["mode"], "task")
        self.assertTrue(metadata["install_nftables"]["write"])
        # 原 call 保持 sync/write，四个旧动作不变
        self.assertEqual(metadata["call"]["mode"], "sync")
        self.assertTrue(metadata["call"]["write"])
        for name in ("hub_pubkey", "probe", "onboard"):
            self.assertEqual(metadata[name]["mode"], "sync", name)
            self.assertFalse(metadata[name]["write"], name)

    def test_install_nftables_action_and_peer_restriction(self) -> None:
        # 1) Peer target 被 E_PEER_FORBIDDEN 拒绝（含 install_nftables 与 fw.apply closePublicSsh）
        peer_res = self.adapter.action_install_nftables(
            self.ctx,
            {"config": self.config("a"), "params": {"target": "a"}},
        )
        self.assertFalse(peer_res["ok"])
        self.assertEqual(peer_res["error"]["code"], "E_PEER_FORBIDDEN")

        peer_fw = self.adapter.action_call_task(
            self.ctx,
            {
                "config": self.config("a"),
                "params": {
                    "target": "a",
                    "verb": "fw.apply",
                    "params": {"mode": "allowlist", "closePublicSsh": True, "rules": [], "baseRev": "none"},
                },
            },
        )
        self.assertFalse(peer_fw["ok"])
        self.assertEqual(peer_fw["error"]["code"], "E_PEER_FORBIDDEN")

        # 2) Hub self 调用 install_nftables：强制仅传 ("nftables",)，忽略外部传入包名
        self.runner.overrides.append(
            lambda argv: RunResult(cmd=argv, rc=0, stdout="nftables v1.0.9 (Old Docwash #3)\n")
            if argv == ["nft", "--version"]
            else None
        )
        with mock.patch("khc.pkg.ensure_packages", return_value={"nftables": "apt-get"}) as pkg_mock:
            res = self.adapter.action_install_nftables(
                self.ctx,
                {"config": self.config(), "params": {"packages": ["nginx"], "target": "self"}},
            )
        pkg_mock.assert_called_once()
        self.assertEqual(pkg_mock.call_args[0][1], ("nftables",))
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["installed"])
        self.assertEqual(res["manager"], "apt-get")
        self.assertIn("nftables", res["nftVersion"])

        # 3) ensure_packages 抛 CommandFailed 时返回带 details 的结构化错误包
        err = CommandFailed("安装 nftables 失败", code="pkg_install_failed", details={"stderr": "E: Unable to locate"})
        with mock.patch("khc.pkg.ensure_packages", side_effect=err):
            fail_res = self.adapter.action_install_nftables(self.ctx, {"config": self.config(), "params": {}})
        self.assertFalse(fail_res["ok"])
        self.assertEqual(fail_res["error"]["code"], "pkg_install_failed")
        self.assertEqual(fail_res["error"]["details"], {"stderr": "E: Unable to locate"})

    def test_actions_mapping_declares_call_task(self) -> None:
        spec = HostOps.actions["call_task"]
        self.assertEqual(spec["mode"], "task")
        self.assertTrue(spec["write"])

    def test_call_task_handlers_exist(self) -> None:
        self.assertTrue(callable(getattr(self.adapter, "action_call_task", None)))
        self.assertTrue(callable(getattr(self.adapter, "_dispatch_call", None)))
        self.assertTrue(callable(getattr(self.adapter, "action_call", None)))


class AdapterIsWriteTests(AdapterTestBase):
    """``call`` / ``call_task`` 的读写必须按 verb 判定，不能整条算写。

    缺陷（2026-11-16）：``call`` 在 actions 里标 ``write: True``，适配器未实现
    ``is_write`` 钩子 → 只读动词也抢节点级写锁 → 面板并发只读请求随机 409 ``busy``，
    表现为「操作失败，请稍后重试」。
    """

    def is_write(self, action: str, params: dict | None = None, *, write: bool = True) -> bool:
        body = {"config": self.config("a"), "params": params or {}}
        return self.adapter.is_write(action, body, {"write": write})

    def test_read_verbs_are_not_writes(self) -> None:
        for verb in ("version", "status", "snapshot", "processes", "svc.list", "svc.logs",
                     "fw.show", "keys.list", "cron.list", "logs.errors"):
            self.assertFalse(self.is_write("call", {"target": "self", "verb": verb}), verb)

    def test_write_verbs_are_writes(self) -> None:
        for verb in ("fw.apply", "fw.confirm", "keys.add", "keys.remove", "svc.restart",
                     "cron.set", "cleanup"):
            self.assertTrue(self.is_write("call", {"target": "self", "verb": verb}), verb)

    def test_writes_decided_per_verb_for_call_task_too(self) -> None:
        self.assertFalse(self.is_write("call_task", {"target": "self", "verb": "status"}))
        self.assertTrue(self.is_write("call_task", {"target": "self", "verb": "fw.apply"}))

    def test_metadata_write_false_always_read(self) -> None:
        """probe/onboard 等本来就不是写动作，任何参数都是读。"""
        self.assertFalse(self.is_write("probe", {"peerId": "a"}, write=False))
        self.assertFalse(self.is_write("hub_pubkey", {}, write=False))

    def is_write(self, action: str, params: dict | None = None, *, write: bool = True) -> bool:
        body = {"config": self.config("a"), "params": params or {}}
        return self.adapter.is_write(action, body, {"write": write})

    def test_unknown_or_missing_verb_is_conservative_write(self) -> None:
        """未知动词、缺 verb、参数畸形一律按写处理：宁可多锁一次，不放过真正的写。"""
        self.assertTrue(self.adapter.is_write("call", {"params": {"verb": "no.such.verb"}}, {"write": True}))
        self.assertTrue(self.adapter.is_write("call", {"params": {"target": "self"}}, {"write": True}))
        self.assertTrue(self.adapter.is_write("call", {"params": {"verb": ""}}, {"write": True}))
        # params 不是 object：action_params 抛 ValidationFailed，钩子仍须保守判定
        self.assertTrue(self.adapter.is_write("call", {"params": "not-an-object"}, {"write": True}))

    def test_other_write_actions_unaffected(self) -> None:
        """非 call/call_task 的动作照旧看 meta.write。"""
        self.assertTrue(self.is_write("apply", {}, write=True))
        self.assertFalse(self.is_write("apply", {}, write=False))


class AdapterCallTaskSubmitTests(AdapterTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.config_data = self.config("a", "b")
        self.apply_config(self.config_data)
        self.kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)

    def submit(self, params: dict, *, key: str = "call-task-1") -> dict:
        return self.kernel.handle_action(
            "host-ops",
            "call_task",
            {"config": self.config_data, "params": params, "idempotencyKey": key},
        )

    def run_task(self, params: dict, *, key: str = "call-task-1") -> tuple[dict, dict]:
        payload = self.submit(params, key=key)
        self.assertTrue(payload["ok"], payload)
        self.assertIn("taskId", payload)
        return payload, wait_task(self.kernel, payload["taskId"])

    def sync_call(self, params: dict) -> dict:
        return self.adapter.action_call(self.ctx, {"config": self.config_data, "params": params})

    @staticmethod
    def comparable(payload: dict) -> dict:
        """去掉耗时/任务包装字段后比较 sync 与 task 结果。"""

        return {key: value for key, value in payload.items() if key not in ("durationMs", "cards")}

    def test_submit_returns_task_envelope(self) -> None:
        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"verb": "version"}}
        payload = self.submit({"target": "self", "verb": "version", "params": {}})
        self.assertEqual(set(payload), {"ok", "taskId"})
        self.assertTrue(payload["ok"])
        self.assertRegex(payload["taskId"], r"^[0-9a-f]{32}$")

    def test_task_done_result_is_same_as_sync_call(self) -> None:
        self.runner.self_result = {
            "ok": True,
            "v": HOST_SCRIPT.SCRIPT_VERSION,
            "data": {"hostname": "hub", "verb": "status"},
        }
        params = {"target": "self", "verb": "status", "params": {}}
        sync_result = self.sync_call(params)
        payload, status = self.run_task(params)
        self.assertEqual(status["state"], "done", status)
        task_result = status["result"]
        self.assertEqual(task_result["ok"], True)
        self.assertEqual(task_result["target"], "self")
        self.assertEqual(task_result["verb"], "status")
        self.assertFalse(task_result["write"])
        self.assertEqual(task_result["v"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(task_result["expectedVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertFalse(task_result["updateRequired"])
        self.assertIn("audit", task_result)
        self.assertIn("durationMs", task_result)
        self.assertEqual(task_result["data"], {"hostname": "hub", "verb": "status"})
        self.assertEqual(self.comparable(task_result), self.comparable(sync_result))
        self.assertEqual(task_result["cards"], [])  # kernel _normalize_task_result 补的
        self.assertTrue(payload["taskId"])

    def test_task_result_peer_uses_same_fixed_ssh_argv(self) -> None:
        _, status = self.run_task({"target": "a", "verb": "status", "params": {"limit": 5}})
        self.assertEqual(status["state"], "done")
        result = status["result"]
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["target"], "a")
        self.assertEqual(result["verb"], "status")
        self.assertFalse(result["write"])
        ssh_calls = self.runner.commands("ssh")
        self.assertEqual(len(ssh_calls), 1)
        argv = ssh_calls[0]
        self.assertEqual(argv[0], "ssh")
        self.assertEqual(argv[argv.index("-p") + 1], "22")
        self.assertIn("StrictHostKeyChecking=yes", argv)
        self.assertEqual(argv[-2], "khcops@10.8.0.12")
        self.assertEqual(argv[-1], "status")
        self.assertEqual(self.runner.last_input(), '{"limit":5}')

    def test_task_write_verb_marks_write_and_audit(self) -> None:
        self.runner.ssh_result = RunResult(
            cmd=["ssh"],
            rc=0,
            stdout=json.dumps({"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"token": "fw-token"}}),
        )
        # §3.5：fw.apply 已被 Peer 拒绝，改用允许的重启类写动词验证 task 的 write/audit 摘要。
        params = {"target": "a", "verb": "svc.restart", "params": {"unit": "demo.service"}}
        _, status = self.run_task(params)
        self.assertEqual(status["state"], "done")
        result = status["result"]
        self.assertTrue(result["ok"])
        self.assertTrue(result["write"])
        self.assertEqual(result["audit"]["verb"], "svc.restart")
        self.assertTrue(result["audit"]["write"])
        self.assertIn("unit", result["audit"]["paramKeys"])
        self.assertEqual(result["data"], {"token": "fw-token"})

    def test_task_result_error_passthrough(self) -> None:
        self.runner.ssh_result = RunResult(cmd=["ssh"], rc=255, stderr="Host key verification failed.")
        _, status = self.run_task({"target": "a", "verb": "status", "params": {}})
        # 适配器返回业务错误信封，任务本身仍是 done（契约：done -> task.result）
        self.assertEqual(status["state"], "done")
        result = status["result"]
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_HOSTKEY_CHANGED")
        self.assertEqual(result["target"], "a")

    def test_task_invalid_params_returns_ok_false_without_running(self) -> None:
        before = len(self.runner.calls)
        for index, params in enumerate(
            (
                {"target": "self", "verb": "rm -rf /", "params": {}},
                {"target": "self", "params": {}},
                {"target": "a", "verb": "status", "params": "not-an-object"},
            )
        ):
            _, status = self.run_task(params, key=f"invalid-{index}")
            self.assertEqual(status["state"], "done")
            self.assertFalse(status["result"]["ok"], params)
            self.assertEqual(status["result"]["error"]["code"], "E_BAD_REQUEST", params)
        self.assertEqual(len(self.runner.calls), before)

    def test_task_old_script_reports_script_old(self) -> None:
        self.runner.ssh_result = RunResult(
            cmd=["ssh"],
            rc=0,
            stdout=json.dumps({"ok": True, "v": "0.9.0", "data": {}}),
        )
        _, status = self.run_task({"target": "a", "verb": "status", "params": {}})
        self.assertEqual(status["state"], "done")
        result = status["result"]
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_SCRIPT_OLD")
        self.assertTrue(result["updateRequired"])


class AdapterCallTaskErrorTests(AdapterCallTaskSubmitTests):
    def test_requires_idempotency_key(self) -> None:
        """写动词走 call_task 必须带 key；只读动词不需要（不抢写锁）。"""

        with self.assertRaises(BadRequest) as caught:
            self.kernel.handle_action(
                "host-ops",
                "call_task",
                {
                    "config": self.config_data,
                    "params": {"target": "self", "verb": "fw.apply", "params": {}},
                },
            )
        self.assertEqual(caught.exception.code, "idempotency_key_required")

    def test_uncaught_exception_sets_task_error_and_releases_lock(self) -> None:
        def boom(_ctx, _body):
            raise RuntimeError("dispatch exploded")

        with mock.patch.object(self.adapter, "_dispatch_call", side_effect=boom):
            payload = self.submit({"target": "self", "verb": "version", "params": {}})
            status = wait_task(self.kernel, payload["taskId"])
        self.assertEqual(status["state"], "error")
        self.assertEqual(status["error"]["code"], "internal_error")
        self.assertIn("RuntimeError", status["error"]["message"])
        # 异常路径也要释放写锁：后续写动作可以正常提交
        ok_payload = self.submit({"target": "self", "verb": "version", "params": {}}, key="after-error")
        self.assertTrue(ok_payload["ok"])
        self.assertEqual(wait_task(self.kernel, ok_payload["taskId"])["state"], "done")

    def test_task_cancel_marks_canceled_and_releases_lock(self) -> None:
        started = threading.Event()
        release = threading.Event()

        def blocking(_ctx, _body):
            started.set()
            self.assertTrue(release.wait(5))
            return {"ok": True, "data": {}, "target": "self", "verb": "version", "write": False}

        with mock.patch.object(self.adapter, "_dispatch_call", side_effect=blocking):
            payload = self.submit({"target": "self", "verb": "version", "params": {}}, key="cancel-1")
            self.assertTrue(started.wait(5))
            self.kernel.tasks.cancel(payload["taskId"])
            release.set()
            status = wait_task(self.kernel, payload["taskId"])
        self.assertEqual(status["state"], "canceled")
        # 取消后写锁同样释放
        ok_payload = self.submit({"target": "self", "verb": "version", "params": {}}, key="after-cancel")
        self.assertEqual(wait_task(self.kernel, ok_payload["taskId"])["state"], "done")


class AdapterCallTaskLockTests(AdapterCallTaskSubmitTests):
    def test_task_holds_write_lock_until_done(self) -> None:
        """写动词任务持锁期间：写动词被挡，只读动词仍可用。

        缺陷背景（2026-11-16）：``call`` 曾整条标成写动作，只读动词也去抢节点级写锁，
        页面并发发起的 ``svc.list`` / ``snapshot`` 会随机 409 ``busy``。原用例的注释
        写「读动作不受影响」，断言却是只读 ``version`` 必须 Busy——把缺陷固定了下来。
        """

        started = threading.Event()
        release = threading.Event()
        real_dispatch = self.adapter._dispatch_call

        def blocking(ctx, body):
            """只让写动词 svc.restart 卡住；只读动词照常直通。"""
            verb = str((body.get("params") or {}).get("verb") or "")
            if verb != "svc.restart":
                return real_dispatch(ctx, body)
            started.set()
            self.assertTrue(release.wait(5))
            return {"ok": True, "data": {"slow": True}, "target": "self", "verb": "svc.restart", "write": True}

        with mock.patch.object(self.adapter, "_dispatch_call", side_effect=blocking):
            payload = self.submit(
                {"target": "self", "verb": "svc.restart", "params": {"unit": "demo.service"}},
                key="lock-1",
            )
            self.assertTrue(started.wait(5))

            # 写动词任务执行期间：另一个写动词被写锁挡住（Busy）
            with self.assertRaises(Busy) as caught:
                self.kernel.handle_action(
                    "host-ops",
                    "call",
                    {
                        "config": self.config_data,
                        "params": {"target": "self", "verb": "svc.restart", "params": {"unit": "other.service"}},
                        "idempotencyKey": "blocked-write",
                    },
                )
            self.assertEqual(caught.exception.code, "busy")

            # 同一期间只读动词不受影响：这正是原缺陷的症状所在
            self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"verb": "svc.list"}}
            readonly = self.kernel.handle_action(
                "host-ops",
                "call",
                {
                    "config": self.config_data,
                    "params": {"target": "self", "verb": "svc.list", "params": {}},
                    "idempotencyKey": "read-only-during-write",
                },
            )
            self.assertTrue(readonly["ok"], readonly)

            self.runner.scan_stdout = f"10.8.0.12 {PUB_A}\n"
            probe = self.kernel.handle_action(
                "host-ops",
                "probe",
                {"config": self.config_data, "params": {"peerId": "a"}},
            )
            self.assertTrue(probe["ok"], probe)

            release.set()
            status = wait_task(self.kernel, payload["taskId"])
        self.assertEqual(status["state"], "done")
        # 任务结束后写锁释放：写动作恢复
        after = self.submit(
            {"target": "self", "verb": "svc.restart", "params": {"unit": "demo.service"}}, key="after-lock"
        )
        self.assertTrue(after["ok"])
        self.assertEqual(wait_task(self.kernel, after["taskId"])["state"], "done")

    def test_idempotent_replay_returns_same_task_id(self) -> None:
        """幂等重放只对写动作生效：同一 key 只发一次 SSH。"""

        self.runner.ssh_result = RunResult(
            cmd=["ssh"], rc=0, stdout=json.dumps({"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {}})
        )
        params = {"target": "a", "verb": "svc.restart", "params": {"unit": "demo.service"}}
        first = self.submit(params, key="replay-1")
        second = self.submit(params, key="replay-1")
        self.assertEqual(first["taskId"], second["taskId"])
        status = wait_task(self.kernel, first["taskId"])
        self.assertEqual(status["state"], "done")
        self.assertTrue(status["result"]["ok"])
        # 同一个 key 只执行一次（只发一次 SSH），第二个请求是幂等重放
        self.assertEqual(len(self.runner.commands("ssh")), 1)

    def test_distinct_keys_submit_distinct_tasks(self) -> None:
        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {}}
        first = self.submit({"target": "self", "verb": "version", "params": {}}, key="k1")
        # 任务持有写锁：等第一个结束再提交第二个（否则应返回 busy）
        self.assertEqual(wait_task(self.kernel, first["taskId"])["state"], "done")
        second = self.submit({"target": "self", "verb": "version", "params": {}}, key="k2")
        self.assertNotEqual(first["taskId"], second["taskId"])
        self.assertEqual(wait_task(self.kernel, second["taskId"])["state"], "done")


# ===========================================================================
# 适配器：脚本 ↔ 适配器端到端（在进程内执行生成的 khc-host）
# ===========================================================================


class AdapterScriptIntegrationTests(AdapterTestBase):
    def test_generated_script_version_end_to_end(self) -> None:
        script = self.adapter.build_script()
        namespace = {"__name__": "khc-host-e2e"}
        exec(compile(script, "khc-host", "exec"), namespace)
        namespace["NFT_AVAILABLE"] = False  # 保证不会调用真实 nft
        version = namespace["main"](["version"], "")
        self.assertTrue(version["ok"])
        self.assertEqual(version["v"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(version["data"]["scriptVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        unknown = namespace["main"](["fw.show"], "")
        self.assertFalse(unknown["ok"])
        # 没装 nft 时为 E_UNSUPPORTED（不会真的碰防火墙）
        self.assertEqual(unknown["error"]["code"], "E_UNSUPPORTED")


# ===========================================================================
# HTTP 契约：动作错误也返回 200 + {ok:false,error}
# ===========================================================================


class HttpContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-hostops-http-")
        self.paths = make_paths(os.path.join(self._tmp.name, "root"))
        self.runner = AdapterRunner()
        self.adapter = HostOps()
        self.kernel = make_kernel(self.paths, [self.adapter], runner=self.runner)
        self.harness = HttpHarness(self.kernel, TEST_TOKEN).start()
        self.addCleanup(self.harness.stop)
        self.addCleanup(self._tmp.cleanup)

    def test_action_error_is_http_200(self) -> None:
        # FakeRunner 不会真的写 key：hub_pubkey 返回 E_SCRIPT_MISSING，但 HTTP 仍是 200
        self.runner.overrides.append(
            lambda cmd: RunResult(cmd=cmd, rc=1, stdout="", stderr="ssh-keygen boom")
            if cmd[0] == "ssh-keygen"
            else None
        )
        status, payload, _ = self.harness.request("POST", "/apps/host-ops/hub_pubkey", payload={"config": {}})
        self.assertEqual(status, 200)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"]["code"], "E_SCRIPT_MISSING")

    def test_call_write_requires_idempotency_key(self) -> None:
        """写动词必须带 key；只读动词不需要（见 test_call_read_does_not_require_key）。"""

        status, payload, _ = self.harness.request(
            "POST",
            "/apps/host-ops/call",
            payload={
                "config": {},
                "params": {"target": "self", "verb": "svc.restart", "params": {"unit": "demo.service"}},
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "idempotency_key_required")

    def test_call_read_does_not_require_key(self) -> None:
        """只读动词不抢写锁，因此也不需要幂等键（缺陷 2026-11-16 的回归点）。"""

        status, payload, _ = self.harness.request(
            "POST",
            "/apps/host-ops/call",
            payload={"config": {}, "params": {"target": "self", "verb": "svc.list", "params": {}}},
        )
        self.assertEqual(status, 200, payload)

    def test_call_self_via_http(self) -> None:
        status, payload, _ = self.harness.request(
            "POST",
            "/apps/host-ops/call",
            payload={
                "config": {},
                "params": {"target": "self", "verb": "version", "params": {}},
                "idempotencyKey": "http-call-1",
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["v"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(payload["data"]["verb"], "version")

    def test_call_task_http_envelope_and_task_polling(self) -> None:
        status, payload, _ = self.harness.request(
            "POST",
            "/apps/host-ops/call_task",
            payload={
                "config": {},
                "params": {"target": "self", "verb": "version", "params": {}},
                "idempotencyKey": "http-task-1",
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        task_id = payload["taskId"]
        wait_task(self.kernel, task_id)
        status, payload, _ = self.harness.request("GET", f"/tasks/{task_id}")
        self.assertEqual(status, 200)
        task = payload["task"]
        self.assertEqual(task["state"], "done")
        self.assertTrue(task["result"]["ok"])
        self.assertEqual(task["result"]["v"], HOST_SCRIPT.SCRIPT_VERSION)

    def test_call_task_requires_idempotency_key(self) -> None:
        """``call_task`` 的幂等键判定同样按 verb：写动词要 key，只读不要。"""

        status, payload, _ = self.harness.request(
            "POST",
            "/apps/host-ops/call_task",
            payload={
                "config": {},
                "params": {"target": "self", "verb": "fw.apply", "params": {}},
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "idempotency_key_required")

    def test_concurrent_read_verbs_over_http_all_succeed(self) -> None:
        """回归（2026-11-16）：进「主机运维」时多个只读动词并发，不允许有请求吃 409 busy。

        原实现把 ``call`` 整条标成写动作，节点级写锁是 ``acquire(blocking=False)``，
        并发只读请求后到者直接 409 ``busy``，面板显示「操作失败，请稍后重试」。
        这里同时打 6 个只读动词，全部必须 200。
        """

        self.runner.self_result = {"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {}}
        verbs = ("version", "svc.list", "cron.list", "fw.show", "keys.list", "logs.errors")
        results: list[tuple[int, dict]] = []
        lock = threading.Lock()

        def hit(verb: str) -> None:
            status, payload, _ = self.harness.request(
                "POST",
                "/apps/host-ops/call",
                payload={"config": {}, "params": {"target": "self", "verb": verb, "params": {}}},
            )
            with lock:
                results.append((status, payload))

        threads = [threading.Thread(target=hit, args=(verb,)) for verb in verbs]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)

        self.assertEqual(len(results), len(verbs), results)
        failures = [
            (status, payload.get("error"))
            for status, payload in results
            if status != 200 or not payload.get("ok")
        ]
        self.assertEqual(failures, [], f"并发只读请求被拒: {failures}")


class ScriptPathResolutionTests(unittest.TestCase):
    """P0-2：SCRIPT_PATH 按实际部署位置解析（hub self ≠ /usr/local/sbin）。"""

    def setUp(self) -> None:
        self._saved_env = os.environ.pop("KHC_HOST_SCRIPT_PATH", None)
        self._saved = HOST_SCRIPT.SCRIPT_PATH
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        HOST_SCRIPT.SCRIPT_PATH = self._saved
        if self._saved_env is not None:
            os.environ["KHC_HOST_SCRIPT_PATH"] = self._saved_env

    def test_resolves_to_real_file_location(self) -> None:
        # 测试环境加载的是仓库内脚本 → 解析为该文件 realpath，而非硬编码路径
        resolved = HOST_SCRIPT._resolve_script_path()
        self.assertEqual(resolved, os.path.realpath(HOST_SCRIPT.__file__))
        self.assertTrue(os.path.isfile(resolved))

    def test_env_override_wins(self) -> None:
        os.environ["KHC_HOST_SCRIPT_PATH"] = "/opt/custom/khc-host"
        try:
            self.assertEqual(HOST_SCRIPT._resolve_script_path(), "/opt/custom/khc-host")
        finally:
            os.environ.pop("KHC_HOST_SCRIPT_PATH", None)

    def test_fallback_when_file_missing(self) -> None:
        with mock.patch.object(HOST_SCRIPT, "__file__", "/nonexistent/khc-host", create=True):
            # __file__ 指向不存在的文件时回退到 peer 标准安装路径
            self.assertEqual(HOST_SCRIPT._resolve_script_path(), "/usr/local/sbin/khc-host")

    def test_rollback_timer_uses_resolved_script_path(self) -> None:
        HOST_SCRIPT.SCRIPT_PATH = "/var/lib/khc-agent/host-ops/khc-host"
        runner = HostRunner()
        runner.on("systemd-run", lambda argv, _i, _t=None: (0, "", ""))
        with mock.patch.object(HOST_SCRIPT, "_run", runner):
            self.assertTrue(HOST_SCRIPT._schedule_rollback("abcd1234"))
        argv = runner.commands("systemd-run")[0]
        self.assertIn("/var/lib/khc-agent/host-ops/khc-host", argv)
        self.assertNotIn("/usr/local/sbin/khc-host", argv)

    def test_rollback_timer_passes_custom_state_dir(self) -> None:
        # hub self：非默认 STATE_DIR 时回滚定时器必须 --setenv 传递，
        # 否则定时器进程按默认 /etc/khc-host 找不到状态、回滚失效
        HOST_SCRIPT.SCRIPT_PATH = "/var/lib/khc-agent/host-ops/khc-host"
        HOST_SCRIPT.STATE_DIR = "/var/lib/khc-agent/host-ops/fw-state"
        runner = HostRunner()
        runner.on("systemd-run", lambda argv, _i, _t=None: (0, "", ""))
        with mock.patch.object(HOST_SCRIPT, "_run", runner):
            self.assertTrue(HOST_SCRIPT._schedule_rollback("abcd1234"))
        argv = runner.commands("systemd-run")[0]
        self.assertIn("--setenv=KHC_HOST_STATE_DIR=/var/lib/khc-agent/host-ops/fw-state", argv)

    def test_rollback_timer_default_state_dir_no_setenv(self) -> None:
        HOST_SCRIPT.STATE_DIR = HOST_SCRIPT.DEFAULT_STATE_DIR
        runner = HostRunner()
        runner.on("systemd-run", lambda argv, _i, _t=None: (0, "", ""))
        with mock.patch.object(HOST_SCRIPT, "_run", runner):
            self.assertTrue(HOST_SCRIPT._schedule_rollback("abcd1234"))
        argv = runner.commands("systemd-run")[0]
        self.assertFalse([part for part in argv if part.startswith("--setenv")])

    def test_state_dir_env_override(self) -> None:
        # 模块级 STATE_DIR 尊重 KHC_HOST_STATE_DIR（hub self 沙箱场景）
        script = os.path.join(ADAPTERS_DIR, "host_ops", "khc_host.py")
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "import os;os.environ['KHC_HOST_STATE_DIR']='/tmp/khc-custom-state';"
                f"import importlib.util as u;spec=u.spec_from_file_location('kh','{script}');"
                "m=u.module_from_spec(spec);spec.loader.exec_module(m);print(m.STATE_DIR)",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "/tmp/khc-custom-state")


# ===========================================================================
# 脚本：logs.errors（只读，近 24 小时错误日志 + 内核 OOM）
# ===========================================================================


class LogsErrorsVerbTests(ScriptTestBase):
    def _journal(self, records: list[dict], oom: list[dict] | None = None) -> None:
        kernel = oom if oom is not None else []

        def handler(argv, input_text):
            if "-k" in argv:
                return (0, "\n".join(json.dumps(item) for item in kernel) + "\n", "")
            return (0, "\n".join(json.dumps(item) for item in records) + "\n", "")

        self.runner.on("journalctl", handler)

    def test_logs_errors_time_window_and_priority(self) -> None:
        self._journal([{"PRIORITY": "3", "__REALTIME_TIMESTAMP": "1700000000000000", "MESSAGE": "boom"}])
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["windowHours"], 24)
        self.assertEqual(result["data"]["count"], 1)
        entry = result["data"]["entries"][0]
        self.assertEqual(entry["priority"], "3")
        self.assertEqual(entry["level"], "err")
        self.assertEqual(entry["time"], 1700000000)
        self.assertEqual(entry["message"], "boom")
        errors_call, oom_call = self.runner.commands("journalctl")
        self.assertIn("-p", errors_call)
        self.assertIn("0..3", errors_call)
        self.assertIn("--since", errors_call)
        self.assertIn("24 hours ago", errors_call)
        self.assertIn("50", errors_call)
        self.assertIn("-k", oom_call)
        self.assertIn("--since", oom_call)
        self.assertIn("24 hours ago", oom_call)

    def test_logs_errors_caps_at_50_entries(self) -> None:
        records = [
            {"PRIORITY": "2", "MESSAGE": f"error-{index}"} for index in range(80)
        ]
        self._journal(records)
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        entries = result["data"]["entries"]
        self.assertEqual(len(entries), 50)
        self.assertEqual(result["data"]["count"], 50)
        self.assertEqual(entries[0]["message"], "error-0")

    def test_logs_errors_clips_and_redacts_each_entry(self) -> None:
        records = [
            {
                "PRIORITY": "0",
                "MESSAGE": "password=hunter2 "
                "token=abcdefghijklmnop Bearer abcdefgh12345678 "
                "https://user:s3cr3t@example.com/x?api_key=leakme "
                "-----BEGIN PRIVATE KEY-----SECRET-----END PRIVATE KEY----- "
                + "A" * 900,
            }
        ]
        self._journal(records)
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        message = result["data"]["entries"][0]["message"]
        self.assertLessEqual(len(message), 300)
        for secret in ("hunter2", "abcdefghijklmnop", "abcdefgh12345678", "s3cr3t", "leakme", "SECRET"):
            self.assertNotIn(secret, message, secret)
        self.assertIn("[REDACTED]", message)

    def test_logs_errors_returns_kernel_oom_records(self) -> None:
        self._journal(
            [{"PRIORITY": "3", "MESSAGE": "caddy.service: 上游不可达"}],
            [
                {"PRIORITY": "4", "MESSAGE": "kernel: caddy started normally"},
                {
                    "PRIORITY": "3",
                    "__REALTIME_TIMESTAMP": "1700000000000000",
                    "MESSAGE": "Out of memory: Killed process 4321 (yes) password=topsecret",
                },
            ],
        )
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["count"], 1)
        oom = result["data"]["oom"]
        self.assertEqual(len(oom), 1)
        self.assertEqual(result["data"]["oomCount"], 1)
        self.assertEqual(oom[0]["level"], "oom")
        self.assertIn("Out of memory", oom[0]["message"])
        self.assertNotIn("topsecret", oom[0]["message"])

    def test_logs_errors_oom_counts_primary_events_only(self) -> None:
        """#36：一次 OOM 的内核行只算一条，其余行作为 context 附在主事件上。"""

        self._journal(
            [],
            [
                {
                    "PRIORITY": "4",
                    "MESSAGE": "kernel: oom_reaper: reaped process 4321 (yes), now anon-rss:0kB",
                },
                {
                    "PRIORITY": "4",
                    "MESSAGE": "kernel: yes invoked oom-killer: gfp_mask=0x100cca(GFP_HIGHUSER_MOVABLE)",
                },
                {
                    "PRIORITY": "3",
                    "__REALTIME_TIMESTAMP": "1700000000000000",
                    "MESSAGE": "kernel: Out of memory: Killed process 4321 (yes) total-vm:1024kB",
                },
                {"PRIORITY": "4", "MESSAGE": "kernel: caddy started normally"},
                {
                    "PRIORITY": "3",
                    "__REALTIME_TIMESTAMP": "1700000100000000",
                    "MESSAGE": "kernel: Memory cgroup out of memory: Killed process 5000 (node)",
                },
            ],
        )
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        oom = result["data"]["oom"]
        self.assertEqual(result["data"]["oomCount"], 2)
        self.assertEqual(len(oom), 2)
        self.assertIn("Killed process 4321", oom[0]["message"])
        self.assertEqual(len(oom[0]["context"]), 2)
        self.assertIn("oom_reaper", oom[0]["context"][0])
        self.assertIn("invoked oom-killer", oom[0]["context"][1])
        self.assertIn("Killed process 5000", oom[1]["message"])
        self.assertEqual(oom[1]["context"], [])

    def test_logs_errors_plain_text_fallback(self) -> None:
        self.runner.on("journalctl", lambda argv, input_text: (0, "raw line\n", ""))
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["entries"][0]["message"], "raw line")

    def test_logs_errors_journalctl_failure_redacts_message(self) -> None:
        self.runner.on(
            "journalctl",
            lambda argv, input_text: (1, "", "No journal files token=SUPERSECRET123"),
        )
        result = self.run_verb("logs.errors")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_UNSUPPORTED")
        self.assertNotIn("SUPERSECRET123", result["error"]["message"])

    def test_logs_errors_is_readonly_verb(self) -> None:
        self._journal([])
        self.assertIn("logs.errors", HOST_SCRIPT.PUBLIC_VERBS)
        self.assertNotIn("logs.errors", HOST_SCRIPT.WRITE_VERBS)
        result = self.run_verb("logs.errors")
        self.assertTrue(result["ok"])


# ===========================================================================
# 脚本：svc.* / cron.*（#E1/E2）
# ===========================================================================


class SvcCatalogTests(ScriptTestBase):
    """ADR-0027：可管理服务目录、启停与防自锁。"""

    UNITS = {
        "caddy.service": ("active", "running", "enabled"),
        "docker.service": ("inactive", "dead", "enabled"),
        "docker.socket": ("active", "listening", "enabled"),
        "khc-agent.service": ("active", "running", "enabled"),
        "cloudflared.service": ("active", "running", "enabled"),
        "khc-fw.service": ("active", "exited", "enabled"),
        "khc-task-1.service": ("active", "running", "transient"),
        "cron.service": ("active", "running", "enabled"),
        "apt-daily.service": ("failed", "failed", "static"),
        "ssh.service": ("active", "running", "enabled"),
    }

    def setUp(self) -> None:
        super().setUp()
        self.units = dict(self.UNITS)
        self.runner.on("systemctl", self._systemctl)
        self.runner.on("systemd-run", lambda argv, input_text: (0, "", ""))

    # -- fixtures -----------------------------------------------------------
    def _systemctl(self, argv, input_text):
        verb = argv[1]
        if verb == "list-units":
            return 0, "".join(f"{u} loaded {a} {sub} d\n" for u, (a, sub, _) in self.units.items()), ""
        if verb == "list-unit-files":
            lines = [f"{u} {e} enabled\n" for u, (_, _, e) in self.units.items()]
            lines.append("wg-quick@.service disabled enabled\n")
            return 0, "".join(lines), ""
        if verb == "show":
            blocks = []
            for unit in (a for a in argv[2:] if not a.startswith("--")):
                if unit not in self.units:
                    blocks.append(f"Id={unit}\nLoadState=not-found")
                    continue
                active, sub, enabled = self.units[unit]
                if "--property=LoadState" in argv:
                    blocks.append("LoadState=loaded")
                    continue
                blocks.append(
                    f"Id={unit}\nLoadState=loaded\nActiveState={active}\nSubState={sub}\n"
                    f"UnitFileState={enabled}\nMemoryCurrent=1048576\nDescription={unit} desc"
                )
            return 0, "\n\n".join(blocks), ""
        if verb == "is-active":
            return (0 if self.units.get(argv[2], ("",))[0] == "active" else 3), "", ""
        return 0, "", ""

    def add_process(self, pid: int, unit: str, *, cmdline: str, listen: list[tuple[str, int]]) -> None:
        """写 /proc/<pid> 与监听套接字；listen 为 (地址, 端口) 列表。"""

        write_proc(self.proc_root, pid, comm=unit.split(".")[0], cmdline=cmdline)
        _write(os.path.join(self.proc_root, str(pid), "cgroup"), f"0::/system.slice/{unit}\n")
        fd_dir = os.path.join(self.proc_root, str(pid), "fd")
        os.makedirs(fd_dir, exist_ok=True)
        table = os.path.join(self.proc_root, "net", "tcp")
        os.makedirs(os.path.dirname(table), exist_ok=True)
        if not os.path.exists(table):
            _write(table, "header\n")
        for index, (address, port) in enumerate(listen):
            inode = str(pid * 100 + index)
            os.symlink(f"socket:[{inode}]", os.path.join(fd_dir, str(index + 3)))
            packed = "".join(f"{int(part):02X}" for part in reversed(address.split(".")))
            with open(table, "a", encoding="utf-8") as handle:
                handle.write(f"0: {packed}:{port:04X} 00000000:0000 0A 0:0 0:0 0 0 0 {inode} 1\n")

    def add_agent(self, address: str = "0.0.0.0") -> None:
        self.add_process(
            10, "khc-agent.service", cmdline="python3 /opt/khc-agent/khc_agent.py run", listen=[(address, 8880)]
        )

    def catalog(self, params: dict | None = None) -> dict:
        result = self.run_verb("svc.catalog", params)
        self.assertTrue(result["ok"], result)
        return {item["unit"]: item for item in result["data"]["services"]}

    def systemctl_writes(self) -> list[list[str]]:
        return [c for c in self.runner.commands("systemctl") if c[1] in ("start", "stop", "restart")]

    # -- svc.catalog --------------------------------------------------------
    def test_catalog_lists_only_manageable_services_and_keeps_stopped_ones(self) -> None:
        self.add_agent()
        self.add_process(20, "caddy.service", cmdline="caddy run", listen=[("0.0.0.0", 443)])
        items = self.catalog()
        self.assertEqual(items["caddy.service"]["group"], "ours")
        self.assertEqual(items["docker.service"]["group"], "common")
        self.assertTrue(items["docker.service"]["canStart"], "停掉的服务仍要列出且可启动")
        self.assertEqual(items["apt-daily.service"]["group"], "other")
        self.assertFalse(items["apt-daily.service"]["canStart"])
        for hidden in ("cron.service", "ssh.service", "khc-fw.service", "khc-task-1.service"):
            self.assertNotIn(hidden, items)
        caddy = items["caddy.service"]
        self.assertEqual(caddy["ports"], [{"proto": "tcp", "port": 443, "scope": "all"}])
        self.assertEqual(caddy["pids"], [20])
        self.assertEqual(caddy["memoryBytes"], 1048576)
        self.assertTrue(caddy["canStop"])
        self.assertFalse(items["khc-agent.service"]["canStop"])
        self.assertIn("连接通道", items["khc-agent.service"]["stopBlockedReason"])

    def test_catalog_hides_ephemeral_udp_ports(self) -> None:
        self.add_process(30, "cloudflared.service", cmdline="cloudflared tunnel run", listen=[("127.0.0.1", 20241)])
        fd_dir = os.path.join(self.proc_root, "30", "fd")
        table = os.path.join(self.proc_root, "net", "udp")
        rows = ["header\n"]
        for index, port in enumerate((51394, 443)):
            inode = str(9000 + index)
            os.symlink(f"socket:[{inode}]", os.path.join(fd_dir, str(20 + index)))
            rows.append(f"0: 00000000:{port:04X} 00000000:0000 07 0:0 0:0 0 0 0 {inode} 1\n")
        _write(table, "".join(rows))
        item = next(s for s in self.run_verb("svc.catalog")["data"]["services"] if s["unit"] == "cloudflared.service")
        self.assertEqual([(p["proto"], p["port"]) for p in item["ports"]], [("udp", 443), ("tcp", 20241)])

    def test_catalog_includes_recorded_app_units(self) -> None:
        self.units["sing-box-main.service"] = ("active", "running", "enabled")
        _write(
            os.path.join(self.data_dir, "app-manifests", "sing-box--main.json"),
            json.dumps({"mode": "root", "units": [{"name": "sing-box-main.service", "scope": "system"}]}),
        )
        self.assertEqual(self.catalog()["sing-box-main.service"]["group"], "ours")

    def test_loopback_agent_blocks_stopping_front_proxies(self) -> None:
        self.add_agent("127.0.0.1")
        items = self.catalog()
        for unit in ("caddy.service", "cloudflared.service"):
            self.assertFalse(items[unit]["canStop"], unit)
            result = self.run_verb("svc.stop", {"unit": unit})
            self.assertEqual(result["error"]["code"], "E_PROTECTED")
        self.assertEqual(self.systemctl_writes(), [])

    def test_control_port_blocks_stopping_its_owner(self) -> None:
        self.add_agent()
        self.add_process(20, "caddy.service", cmdline="caddy run", listen=[("0.0.0.0", 8443)])
        self.assertFalse(self.catalog({"controlPort": 8443})["caddy.service"]["canStop"])
        result = self.run_verb("svc.stop", {"unit": "caddy.service", "controlPort": 8443})
        self.assertEqual(result["error"]["code"], "E_PROTECTED")
        self.assertTrue(self.run_verb("svc.stop", {"unit": "caddy.service", "controlPort": 8880})["ok"])
        bad = self.run_verb("svc.stop", {"unit": "caddy.service", "controlPort": "8443"})
        self.assertEqual(bad["error"]["code"], "E_BAD_REQUEST")

    # -- svc.start / svc.stop ----------------------------------------------
    def test_start_and_stop_only_catalog_units(self) -> None:
        self.add_agent()
        for verb in ("svc.start", "svc.stop"):
            for unit in ("cron.service", "ssh.service", "systemd-resolved.service", "khc-fw.service"):
                result = self.run_verb(verb, {"unit": unit})
                self.assertEqual(result["error"]["code"], "E_PROTECTED", f"{verb} {unit}")
        self.assertEqual(self.systemctl_writes(), [])
        self.assertTrue(self.run_verb("svc.start", {"unit": "docker.service"})["ok"])
        self.assertTrue(self.run_verb("svc.stop", {"unit": "docker.service"})["ok"])
        self.assertEqual(
            self.systemctl_writes(),
            [
                ["systemctl", "start", "docker.service", "docker.socket"],
                ["systemctl", "stop", "docker.service", "docker.socket"],
            ],
        )

    def test_agent_can_never_be_stopped(self) -> None:
        result = self.run_verb("svc.stop", {"unit": "khc-agent.service"})
        self.assertEqual(result["error"]["code"], "E_PROTECTED")
        self.assertEqual(self.systemctl_writes(), [])

    def test_start_stop_require_root_and_are_hub_only(self) -> None:
        for verb in ("svc.start", "svc.stop"):
            self.assertIn(verb, HOST_SCRIPT.WRITE_VERBS)
            self.assertNotIn(verb, PEER_SAFE_WRITE_VERBS)
            self.assertNotIn(verb, HOST_SCRIPT.PEER_ALLOWED_VERBS)
            peer = HOST_SCRIPT.main(["--peer", verb], json.dumps({"unit": "caddy.service"}))
            self.assertEqual(peer["error"]["code"], "E_PEER_FORBIDDEN")
        self.assertIn("svc.catalog", HOST_SCRIPT.PEER_ALLOWED_VERBS)
        HOST_SCRIPT.ROOT_OVERRIDE = False
        result = self.run_verb("svc.stop", {"unit": "caddy.service"})
        self.assertEqual(result["error"]["code"], "E_NO_PRIV")

    # -- 延迟重启 -------------------------------------------------------------
    def test_restarting_control_channel_is_delayed(self) -> None:
        self.add_agent("127.0.0.1")
        result = self.run_verb("svc.restart", {"unit": "cloudflared.service"})
        self.assertTrue(result["data"]["delayed"])
        self.assertIn("2 秒后重启", result["data"]["note"])
        self.assertEqual(
            self.runner.commands("systemd-run"),
            [
                [
                    "systemd-run",
                    "--on-active=2",
                    "--timer-property=AccuracySec=100ms",
                    "--collect",
                    "systemctl",
                    "restart",
                    "cloudflared.service",
                ]
            ],
        )
        self.assertEqual(self.systemctl_writes(), [])

    def test_restarting_ordinary_service_is_immediate(self) -> None:
        self.add_agent()
        result = self.run_verb("svc.restart", {"unit": "caddy.service"})
        self.assertNotIn("delayed", result["data"])
        self.assertEqual(self.systemctl_writes(), [["systemctl", "restart", "caddy.service"]])


class PkgUpgradeTests(ScriptTestBase):
    """ADR-0028：Caddy / cloudflared 的版本查询、加源与升级。"""

    def setUp(self) -> None:
        super().setUp()
        self.bin_dir = os.path.join(self.tmp, "usr-bin")
        self.keyrings = os.path.join(self.tmp, "keyrings")
        self.sources = os.path.join(self.tmp, "sources.list.d")
        for directory in (self.bin_dir, self.keyrings, self.sources):
            os.makedirs(directory, exist_ok=True)
        HOST_SCRIPT.PKG_BIN_DIR = self.bin_dir
        HOST_SCRIPT.KEYRING_DIR = self.keyrings
        HOST_SCRIPT.APT_SOURCES_DIR = self.sources
        HOST_SCRIPT.APT_AVAILABLE = True
        for name in ("caddy", "cloudflared"):
            _write(os.path.join(self.bin_dir, name), "old-binary")
        self.installed = "2.11.4"
        self.candidate = "2.11.9"
        self.repo = True
        self.verify_output = ""
        self.held = ""
        self.apt_rc = 0
        self.runner.on("dpkg-query", lambda argv, i: (0, f"installed\t{self.installed}", ""))
        self.runner.on("dpkg --verify", lambda argv, i: (0, self.verify_output, ""))
        self.runner.on("dpkg --compare-versions", lambda argv, i: (0, "", ""))
        self.runner.on("apt-mark", lambda argv, i: (0, self.held, ""))
        self.runner.on("env", self._policy)
        self.runner.on("apt-get", self._apt_get)
        self.runner.on("systemctl", self._systemctl)

    def _policy(self, argv, input_text):
        source = "        500 https://example.invalid/deb any-version/main arm64 Packages\n" if self.repo else ""
        return 0, (
            f"pkg:\n  Installed: {self.installed}\n  Candidate: {self.candidate}\n  Version table:\n"
            f"     {self.candidate} 500\n{source} *** {self.installed} 100\n        100 /var/lib/dpkg/status\n"
        ), ""

    def _apt_get(self, argv, input_text):
        if argv[1] == "install":
            if self.apt_rc == 0:
                self.installed = argv[-1].split("=", 1)[1]
            return self.apt_rc, "", "" if self.apt_rc == 0 else "E: dpkg was interrupted"
        return 0, "", ""

    def _systemctl(self, argv, input_text):
        if argv[1] == "show" and "--property=ExecStart" in argv:
            name = argv[2].split("@")[0].replace(".service", "")
            return 0, f"{{ path={os.path.join(self.bin_dir, name)} ; argv[]=x }}", ""
        if argv[1] == "list-units":
            return 0, "caddy.service loaded active running d\ncloudflared.service loaded active running d\n", ""
        return 0, "", ""

    def helper_calls(self) -> list[list[str]]:
        return [c["argv"] for c in self.runner.calls if HOST_SCRIPT._PKG_VERIFY_PY in c["argv"]]

    def status(self, unit: str = "caddy.service") -> dict:
        result = self.run_verb("pkg.status", {"unit": unit})
        self.assertTrue(result["ok"], result)
        return result["data"]

    def test_status_reports_candidate_from_repo(self) -> None:
        data = self.status()
        self.assertEqual(
            (data["supported"], data["installed"], data["candidate"], data["upgradable"], data["hasRepo"]),
            (True, "2.11.4", "2.11.9", True, True),
        )
        self.assertFalse(data["canAddRepo"])

    def test_status_refuses_other_units(self) -> None:
        result = self.run_verb("pkg.status", {"unit": "docker.service"})
        self.assertEqual(result["error"]["code"], "E_PROTECTED")

    def test_replaced_or_held_binary_is_unsupported(self) -> None:
        self.verify_output = f"??5??????   {os.path.join(self.bin_dir, 'caddy')}\n"
        self.assertIn("不一致", self.status()["reason"])
        self.verify_output = ""
        self.held = "caddy\n"
        self.assertIn("hold", self.status()["reason"])

    def test_upgrade_installs_candidate_and_verifies_service(self) -> None:
        result = self.run_verb("pkg.upgrade", {"unit": "caddy.service", "version": "2.11.9"})
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["data"]["delayed"])
        install = next(c for c in self.runner.commands("apt-get") if c[1] == "install")
        self.assertEqual(install[-1], "caddy=2.11.9")
        self.assertIn("--only-upgrade", install)
        self.assertEqual(self.helper_calls()[0][-1], "caddy.service")
        backup = os.path.join(self.data_dir, "host-ops", "pkg", "caddy.bak")
        with open(backup, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "old-binary")

    def test_upgrade_only_to_current_candidate(self) -> None:
        result = self.run_verb("pkg.upgrade", {"unit": "caddy.service", "version": "2.11.8"})
        self.assertEqual(result["error"]["code"], "E_CONFLICT")
        self.assertEqual([c for c in self.runner.commands("apt-get") if c[1] == "install"], [])

    def test_control_channel_upgrade_restarts_detached(self) -> None:
        write_proc(self.proc_root, 10, comm="python3", cmdline="python3 /opt/khc-agent/khc_agent.py run")
        HOST_SCRIPT_loopback = HOST_SCRIPT._agent_loopback_only
        HOST_SCRIPT._agent_loopback_only = lambda sockets: True
        self.addCleanup(setattr, HOST_SCRIPT, "_agent_loopback_only", HOST_SCRIPT_loopback)
        result = self.run_verb("pkg.upgrade", {"unit": "cloudflared.service", "version": "2.11.9"})
        self.assertTrue(result["data"]["delayed"], result)
        self.assertEqual(self.helper_calls()[0][0], "systemd-run")
        self.assertEqual(result["data"]["lastUpgrade"]["state"], "pending")

    def test_failed_install_is_recorded(self) -> None:
        self.apt_rc = 100
        result = self.run_verb("pkg.upgrade", {"unit": "caddy.service", "version": "2.11.9"})
        self.assertEqual(result["error"]["code"], "E_INVALID")
        self.assertEqual(len(self.helper_calls()), 1)

    def test_add_repo_writes_signed_source_and_is_reverted_when_useless(self) -> None:
        self.repo = False
        HOST_SCRIPT.FETCH_BYTES = lambda url, limit: b"\x99\x02key"
        source = os.path.join(self.sources, "cloudflared.list")
        keyring = os.path.join(self.keyrings, "cloudflare-main.gpg")
        result = self.run_verb("pkg.add-repo", {"unit": "cloudflared.service"})
        self.assertEqual(result["error"]["code"], "E_IO")
        self.assertFalse(os.path.exists(source))

        def add_repo(argv, input_text):
            if argv[1] == "update":
                self.repo = True
            return 0, "", ""

        self.runner.on("apt-get", add_repo)
        writes: list[str] = []
        self.runner.on(os.path.basename(sys.executable), lambda argv, i: (writes.append(argv[-1]), (0, "", ""))[1])
        result = self.run_verb("pkg.add-repo", {"unit": "cloudflared.service"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(writes, [keyring])
        with open(source, encoding="utf-8") as handle:
            self.assertIn(f"signed-by={keyring}] https://pkg.cloudflare.com/cloudflared any main", handle.read())

    def test_add_repo_only_for_cloudflared_without_repo(self) -> None:
        result = self.run_verb("pkg.add-repo", {"unit": "cloudflared.service"})
        self.assertEqual(result["error"]["code"], "E_CONFLICT")

    def test_writes_are_hub_root_only(self) -> None:
        HOST_SCRIPT.ROOT_OVERRIDE = False
        result = self.run_verb("pkg.check", {"unit": "caddy.service"})
        self.assertEqual(result["error"]["code"], "E_NO_PRIV")
        for verb in ("pkg.check", "pkg.add-repo", "pkg.upgrade"):
            self.assertIn(verb, HOST_SCRIPT.WRITE_VERBS)
            self.assertNotIn(verb, HOST_SCRIPT.PEER_ALLOWED_VERBS)
        self.assertIn("pkg.status", HOST_SCRIPT.PEER_ALLOWED_VERBS)


class VendorCleanupTests(ScriptTestBase):
    """ADR-0029：云厂商组件的检测、停用与卸载。"""

    def setUp(self) -> None:
        super().setUp()
        self.root = os.path.join(self.tmp, "root")
        os.makedirs(self.root)
        HOST_SCRIPT.VENDOR_ROOT = self.root
        HOST_SCRIPT.VENDOR_OWNER_UID = os.getuid()
        self.units: dict[str, list[str]] = {}
        self.packages: set[str] = set()
        self.simulate = ""
        self.runner.on("systemctl", self._systemctl)
        self.runner.on("dpkg-query", lambda argv, i: (0, "installed", "") if argv[-1] in self.packages else (1, "", ""))
        self.runner.on("apt-get", lambda argv, i: (0, self.simulate if "-s" in argv else "", ""))

    def _systemctl(self, argv, input_text):
        if argv[1] == "list-unit-files":
            return 0, "".join(f"{u} enabled enabled\n" for u in self.units), ""
        if argv[1] == "show":
            return 0, "\n\n".join(
                f"Id={u}\nActiveState={s[0]}\nUnitFileState={s[1]}\nExecStart={{ path={s[2]} ; argv[]=x }}"
                for u, s in self.units.items()
            ), ""
        if argv[1] == "disable":
            for unit in argv[3:]:
                self.units[unit][0:2] = ["inactive", "disabled"]
        return 0, "", ""

    def add_exe(self, pid: int, name: str, exe: str) -> None:
        write_proc(self.proc_root, pid, comm=name, cmdline=f"./{name}")
        os.symlink(exe, os.path.join(self.proc_root, str(pid), "exe"))

    def add_script(self, path: str, mode: int = 0o755) -> str:
        full = os.path.join(self.root, path.lstrip("/"))
        _write(full, "#!/bin/bash\n")
        current = full
        while current != self.root:
            os.chmod(current, 0o755)
            current = os.path.dirname(current)
        os.chmod(full, mode)
        return full

    def components(self) -> dict:
        result = self.run_verb("vendor.list")
        self.assertTrue(result["ok"], result)
        return {item["id"]: item for item in result["data"]["components"]}

    def test_detects_by_unit_name_exec_path_and_relative_process(self) -> None:
        self.units["aegis.service"] = ["active", "enabled", "/etc/init.d/aegis"]
        self.units["cloudassist-custom.service"] = ["active", "enabled", "/usr/local/share/aliyun-assist/1.0/aliyun-service"]
        self.units["ssh.service"] = ["active", "enabled", "/usr/local/aegis/fake"]
        self.units["cron.service"] = ["active", "enabled", "/usr/sbin/cron"]
        self.add_exe(20, "telescope", "/usr/local/telescope/bin/telescope")
        found = self.components()
        self.assertEqual(sorted(found), ["aliyun-assist", "aliyun-security", "huawei-monitor"])
        self.assertEqual([u["unit"] for u in found["aliyun-security"]["units"]], ["aegis.service"])
        self.assertEqual([u["unit"] for u in found["aliyun-assist"]["units"]], ["cloudassist-custom.service"])
        self.assertEqual(found["huawei-monitor"]["processes"], ["telescope"])
        self.assertFalse(found["huawei-monitor"]["canDisable"])
        self.assertIsNone(found["aliyun-security"]["uninstallMethod"])

    def test_disable_reports_processes_that_survive(self) -> None:
        self.units["hostguard.service"] = ["active", "enabled", "/etc/init.d/hostguard"]
        self.add_exe(21, "hostguard", "/usr/local/hostguard/bin/hostguard")
        result = self.run_verb("vendor.disable", {"id": "huawei-security"})
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["data"]["running"])
        self.assertEqual(result["data"]["processes"], ["hostguard"])
        self.assertIn(["systemctl", "disable", "--now", "hostguard.service"], self.runner.commands("systemctl"))

    def test_console_only_component_offers_no_local_action(self) -> None:
        self.units["aegis.service"] = ["active", "enabled", "/etc/init.d/aegis"]
        item = self.components()["aliyun-security"]
        self.assertFalse(item["canDisable"])
        self.assertIsNone(item["uninstallMethod"])
        self.assertIn("控制台", item["uninstallBlockedReason"])
        for verb, params in (("vendor.disable", {}), ("vendor.uninstall", {"confirm": "aliyun-security"})):
            result = self.run_verb(verb, {"id": "aliyun-security", **params})
            self.assertEqual(result["error"]["code"], "E_UNSUPPORTED", verb)
        self.assertNotIn("disable", [c[1] for c in self.runner.commands("systemctl")])

    def test_assist_daemon_is_stopped_before_disable_and_deleted_before_purge(self) -> None:
        daemon = self.add_script("/usr/local/share/assist-daemon/assist_daemon")
        self.units["aliyun.service"] = ["active", "enabled", "/usr/local/share/aliyun-assist/1.0/aliyun-service"]
        order: list[str] = []
        self.runner.on("assist_daemon", lambda argv, i: (order.append(argv[1]), (0, "", ""))[1])
        self.run_verb("vendor.disable", {"id": "aliyun-assist"})
        self.assertEqual(order, ["--stop"])
        self.assertIn([daemon, "--stop"], self.runner.commands("assist_daemon"))
        self.packages.add("aliyun-assist")
        self.simulate = "Purg aliyun-assist [1]\n"
        self.run_verb("vendor.uninstall", {"id": "aliyun-assist", "confirm": "aliyun-assist"})
        self.assertEqual(order, ["--stop", "--delete"])

    def test_uninstall_requires_confirm_and_runs_only_safe_local_script(self) -> None:
        script = self.add_script("/usr/local/qcloud/YunJing/uninst.sh")
        missing = self.run_verb("vendor.uninstall", {"id": "tencent-security"})
        self.assertEqual(missing["error"]["code"], "E_BAD_REQUEST")
        self.assertEqual(self.runner.commands("bash"), [])
        result = self.run_verb("vendor.uninstall", {"id": "tencent-security", "confirm": "tencent-security"})
        self.assertTrue(result["ok"], result)
        [command] = self.runner.commands("bash")
        # 在脚本自己的目录里执行
        self.assertEqual(command[-2:], [os.path.dirname(script), script])
        self.assertIn('cd -- "$1"', command[2])

    def test_world_writable_script_is_refused(self) -> None:
        self.add_script("/usr/local/qcloud/YunJing/uninst.sh", mode=0o777)
        item = self.components()["tencent-security"]
        self.assertIsNone(item["uninstallMethod"])
        self.assertIn("不安全", item["uninstallBlockedReason"])

    def test_apt_purge_refuses_collateral_removal(self) -> None:
        self.units["google-osconfig-agent.service"] = ["active", "enabled", "/usr/bin/google_osconfig_agent"]
        self.packages.add("google-osconfig-agent")
        self.simulate = "Purg google-osconfig-agent [1]\nRemv gce-compute-image-packages [1]\n"
        result = self.run_verb("vendor.uninstall", {"id": "google-osconfig", "confirm": "google-osconfig"})
        self.assertEqual(result["error"]["code"], "E_PROTECTED")
        self.assertIn("gce-compute-image-packages", result["error"]["message"])
        self.simulate = "Purg google-osconfig-agent [1]\n"
        self.run_verb("vendor.uninstall", {"id": "google-osconfig", "confirm": "google-osconfig"})
        self.assertIn(["apt-get", "purge", "-y", "google-osconfig-agent"], self.runner.commands("apt-get"))

    def test_snap_component_uses_snap_remove(self) -> None:
        os.makedirs(os.path.join(self.root, "snap", "amazon-ssm-agent"))
        self.units["snap.amazon-ssm-agent.amazon-ssm-agent.service"] = ["active", "enabled", "/usr/bin/snap"]
        self.assertEqual(self.components()["aws-ssm"]["uninstallMethod"], "snap")
        self.run_verb("vendor.uninstall", {"id": "aws-ssm", "confirm": "aws-ssm"})
        self.assertEqual(self.runner.commands("snap"), [["snap", "remove", "amazon-ssm-agent"]])

    def test_uninstall_clears_failed_record_of_removed_units(self) -> None:
        self.units["google-osconfig-agent.service"] = ["failed", "enabled", "/usr/bin/google_osconfig_agent"]
        self.packages.add("google-osconfig-agent")
        self.simulate = "Purg google-osconfig-agent [1]\n"
        reset = ["systemctl", "reset-failed", "google-osconfig-agent.service"]

        def apt_get(argv, input_text):
            if argv[1] == "purge":
                self.units.clear()
                self.packages.clear()
            return 0, self.simulate if "-s" in argv else "", ""

        self.runner.on("apt-get", apt_get)
        self.run_verb("vendor.uninstall", {"id": "google-osconfig", "confirm": "google-osconfig"})
        self.assertIn(reset, self.runner.commands("systemctl"))

    def test_uninstall_keeps_failed_record_when_component_remains(self) -> None:
        self.units["google-osconfig-agent.service"] = ["failed", "enabled", "/usr/bin/google_osconfig_agent"]
        self.packages.add("google-osconfig-agent")
        self.simulate = "Purg google-osconfig-agent [1]\n"
        self.run_verb("vendor.uninstall", {"id": "google-osconfig", "confirm": "google-osconfig"})
        self.assertNotIn("reset-failed", [c[1] for c in self.runner.commands("systemctl")])

    def test_login_critical_agents_are_never_listed_and_writes_are_hub_only(self) -> None:
        for unit in ("cloud-init.service", "qemu-guest-agent.service", "google-guest-agent.service", "walinuxagent.service"):
            self.units[unit] = ["active", "enabled", f"/usr/bin/{unit.split('.')[0]}"]
        self.assertEqual(self.components(), {})
        self.assertEqual(
            self.run_verb("vendor.disable", {"id": "cloud-init"})["error"]["code"], "E_PROTECTED"
        )
        for verb in ("vendor.disable", "vendor.enable", "vendor.uninstall"):
            self.assertIn(verb, HOST_SCRIPT.WRITE_VERBS)
            self.assertNotIn(verb, HOST_SCRIPT.PEER_ALLOWED_VERBS)


class SvcCronVerbTests(ScriptTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.cron_dir = os.path.join(self.tmp, "cron.d")
        os.makedirs(self.cron_dir, exist_ok=True)
        HOST_SCRIPT.CRON_DIR = self.cron_dir

    # -- svc.list -----------------------------------------------------------
    def test_svc_list_parses_running_and_failed_services(self) -> None:
        self.runner.on(
            "systemctl",
            lambda argv, input_text: (
                0,
                "caddy.service loaded active running Caddy\n"
                "node-exporter.service loaded failed failed Exporter\n"
                "user-1000.slice loaded active active User Slice\n"
                "cron.service loaded active running Regular background\n",
                "",
            ),
        )
        result = self.run_verb("svc.list")
        self.assertTrue(result["ok"])
        services = result["data"]["services"]
        units = [item["unit"] for item in services]
        self.assertIn("caddy.service", units)
        self.assertIn("node-exporter.service", units)
        self.assertNotIn("user-1000.slice", units, "非 .service 单元必须跳过")
        caddy = next(item for item in services if item["unit"] == "caddy.service")
        self.assertEqual(caddy["active"], "active")
        self.assertEqual(caddy["sub"], "running")
        self.assertEqual(caddy["description"], "Caddy")
        self.assertEqual(result["data"]["count"], len(services))

    def test_svc_list_passes_plain_flag(self) -> None:
        # failed 单元默认带 "●" 前缀；不加 --plain 会被解析器丢掉，
        # 导致状态带说 N 个失败、列表里却看不到。
        calls: list[list[str]] = []

        def respond(argv, input_text):
            calls.append(list(argv))
            return (0, "caddy.service loaded active running Caddy\n", "")

        self.runner.on("systemctl", respond)
        result = self.run_verb("svc.list")
        self.assertTrue(result["ok"])
        self.assertTrue(calls)
        self.assertIn("--plain", calls[0])

    def test_svc_list_unavailable(self) -> None:
        self.runner.on("systemctl", lambda argv, input_text: (1, "", "System has not been booted"))
        result = self.run_verb("svc.list")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_UNSUPPORTED")

    # -- svc.logs -----------------------------------------------------------
    def test_svc_logs_returns_journctl_tail(self) -> None:
        self.runner.on(
            "journalctl",
            lambda argv, input_text: (0, "\n".join(f"line-{i}" for i in range(10)) + "\n", ""),
        )
        result = self.run_verb("svc.logs", {"unit": "caddy.service", "lines": 5})
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["unit"], "caddy.service")
        self.assertEqual(result["data"]["lines"], [f"line-{i}" for i in range(5, 10)])
        argv = self.runner.commands("journalctl")[-1]
        self.assertIn("-n", argv)
        self.assertIn("5", argv)

    def test_svc_logs_rejects_bad_unit_and_range(self) -> None:
        self.runner.on("journalctl", lambda argv, input_text: (0, "", ""))
        result = self.run_verb("svc.logs", {"unit": "wg-quick@wg0"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("svc.logs", {"unit": "ssh.service"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")
        result = self.run_verb("svc.logs", {"unit": "caddy.service", "lines": 201})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("svc.logs", {"unit": "systemd-journald.service"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")

    def test_svc_logs_journalctl_failure(self) -> None:
        self.runner.on("journalctl", lambda argv, input_text: (1, "", "No journal files"))
        result = self.run_verb("svc.logs", {"unit": "caddy.service"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_UNSUPPORTED")

    # -- svc.restart --------------------------------------------------------
    def test_svc_restart_runs_and_reports_active(self) -> None:
        self.runner.on("systemctl", lambda argv, input_text: (0, "", ""))
        result = self.run_verb("svc.restart", {"unit": "caddy.service"})
        self.assertTrue(result["ok"])
        self.assertTrue(result["data"]["restarted"])
        self.assertTrue(result["data"]["active"])
        restart_calls = [call for call in self.runner.commands("systemctl") if "restart" in call]
        self.assertEqual(restart_calls, [["systemctl", "restart", "caddy.service"]])
        self.assertTrue(any("is-active" in call for call in self.runner.commands("systemctl")))

    def test_svc_restart_rejects_protected_and_reports_failure(self) -> None:
        for unit in ("ssh.service", "sshd.service", "dbus.service", "systemd-timesyncd.service"):
            result = self.run_verb("svc.restart", {"unit": unit})
            self.assertFalse(result["ok"], unit)
            self.assertEqual(result["error"]["code"], "E_PROTECTED", unit)
        result = self.run_verb("svc.restart", {"unit": "caddy.socket"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")

        self.runner.on("systemctl", lambda argv, input_text: (1, "", "Job failed"))
        result = self.run_verb("svc.restart", {"unit": "caddy.service"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_INVALID")

    def test_svc_restart_khc_agent_returns_note(self) -> None:
        self.runner.on("systemctl", lambda argv, input_text: (0, "", ""))
        result = self.run_verb("svc.restart", {"unit": "khc-agent.service"})
        self.assertTrue(result["ok"])
        self.assertIn("note", result["data"])
        self.assertIn("短暂中断", result["data"]["note"])

    def test_svc_list_includes_managed_app_user_units(self) -> None:
        self.runner.on(
            "systemctl",
            lambda argv, input_text: (0, "caddy.service loaded active running Caddy\n", ""),
        )

        def runuser_handler(argv, input_text):
            if "khc-app-broken" in argv:
                return (1, "", "Failed to connect to bus")
            return (
                0,
                "khc-magpie-default.service loaded active running magpie gateway\n"
                "dbus.service loaded active running D-Bus\n",
                "",
            )

        self.runner.on("runuser", runuser_handler)
        with mock.patch.object(
            HOST_SCRIPT,
            "_list_app_users",
            return_value=[("khc-app-broken", 993), ("khc-app-magpie", 994)],
        ):
            result = self.run_verb("svc.list")
        self.assertTrue(result["ok"])
        services = result["data"]["services"]
        self.assertEqual([s["unit"] for s in services], ["caddy.service", "khc-magpie-default.service"])
        self.assertNotIn("scope", services[0])
        self.assertEqual(
            services[1],
            {
                "unit": "khc-magpie-default.service",
                "load": "loaded",
                "active": "active",
                "sub": "running",
                "description": "magpie gateway",
                "scope": "user",
                "user": "khc-app-magpie",
            },
        )
        runuser_calls = self.runner.commands("runuser")
        self.assertTrue(any("XDG_RUNTIME_DIR=/run/user/994" in call for call in runuser_calls))
        self.assertTrue(any("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/994/bus" in call for call in runuser_calls))

    def test_svc_list_includes_cloudflared_units(self) -> None:
        self.runner.on(
            "systemctl",
            lambda argv, input_text: (
                0,
                "caddy.service loaded active running Caddy\n"
                "cloudflared.service loaded active running Cloudflare Tunnel\n"
                "cloudflared@edge.service loaded active running Cloudflare Tunnel edge\n"
                "cron.service loaded active running Regular background program processing daemon\n",
                "",
            ),
        )
        with mock.patch.object(HOST_SCRIPT, "_list_app_users", return_value=[]):
            result = self.run_verb("svc.list")
        self.assertTrue(result["ok"])
        units = [s["unit"] for s in result["data"]["services"]]
        self.assertEqual(units, ["caddy.service", "cloudflared.service", "cloudflared@edge.service"])

    def test_ops_systemd_from_view_includes_cloudflared_only_when_present(self) -> None:
        from khc import ops as khc_ops

        class _View:
            def __init__(self, units):
                self._units = units

            def snapshot(self, *, force=False):
                return self._units

        with_cf = khc_ops._systemd_from_view(
            _View(
                {
                    "khc-agent.service": ("loaded", "active", "running"),
                    "caddy.service": ("loaded", "active", "running"),
                    "cloudflared.service": ("loaded", "active", "running"),
                }
            )
        )
        self.assertIsNotNone(with_cf)
        self.assertEqual(
            with_cf["services"],
            [
                {"name": "khc-agent", "state": "active"},
                {"name": "caddy", "state": "active"},
                {"name": "cloudflared", "state": "active"},
            ],
        )

        without_cf = khc_ops._systemd_from_view(
            _View(
                {
                    "khc-agent.service": ("loaded", "active", "running"),
                    "caddy.service": ("loaded", "active", "running"),
                }
            )
        )
        self.assertIsNotNone(without_cf)
        self.assertEqual(
            without_cf["services"],
            [
                {"name": "khc-agent", "state": "active"},
                {"name": "caddy", "state": "active"},
            ],
        )

    def test_svc_user_scope_logs_restart_reset_and_rejects_bad_user(self) -> None:
        self.runner.on(
            "journalctl",
            lambda argv, input_text: (0, "2026-11-24T23:00:00+0800 magpie[1]: ready\n", ""),
        )
        self.runner.on(
            "runuser",
            lambda argv, input_text: (0, "failed\n" if "is-failed" in argv else "", ""),
        )
        with mock.patch.object(HOST_SCRIPT, "_lookup_app_uid", return_value=994):
            logs_res = self.run_verb(
                "svc.logs",
                {"unit": "khc-magpie-default.service", "user": "khc-app-magpie", "lines": 50},
            )
            self.assertTrue(logs_res["ok"])
            self.assertEqual(logs_res["data"]["user"], "khc-app-magpie")
            j_argv = self.runner.commands("journalctl")[-1]
            self.assertIn("_UID=994", j_argv)
            self.assertIn("_SYSTEMD_USER_UNIT=khc-magpie-default.service", j_argv)

            restart_res = self.run_verb(
                "svc.restart",
                {"unit": "khc-magpie-default.service", "user": "khc-app-magpie"},
            )
            self.assertTrue(restart_res["ok"])
            self.assertTrue(restart_res["data"]["restarted"])
            self.assertEqual(restart_res["data"]["user"], "khc-app-magpie")
            r_calls = self.runner.commands("runuser")
            self.assertTrue(
                any(
                    call[:4] == ["runuser", "-u", "khc-app-magpie", "--"]
                    and "restart" in call
                    and "khc-magpie-default.service" in call
                    for call in r_calls
                )
            )
            self.assertTrue(any("is-active" in call for call in r_calls))

            reset_res = self.run_verb(
                "svc.reset-failed",
                {"unit": "khc-magpie-default.service", "user": "khc-app-magpie"},
            )
            self.assertTrue(reset_res["ok"])
            self.assertTrue(reset_res["data"]["stillFailed"])
            self.assertEqual(reset_res["data"]["user"], "khc-app-magpie")
            self.assertTrue(any("reset-failed" in call for call in self.runner.commands("runuser")))

        for bad_user in ("root", "ubuntu", "khc-app-../etc", "khc-app;id"):
            for verb in ("svc.logs", "svc.restart", "svc.reset-failed"):
                err = self.run_verb(verb, {"unit": "khc-magpie-default.service", "user": bad_user})
                self.assertFalse(err["ok"], f"{verb} should reject {bad_user}")
                self.assertEqual(err["error"]["code"], "E_BAD_REQUEST")

        missing_res = self.run_verb(
            "svc.restart",
            {"unit": "khc-magpie-default.service", "user": "khc-app-not-exists-xyz"},
        )
        self.assertFalse(missing_res["ok"])
        self.assertEqual(missing_res["error"]["code"], "E_BAD_REQUEST")

    # -- cron.list / cron.set ------------------------------------------------
    def test_cron_list_reports_dir_unavailable(self) -> None:
        HOST_SCRIPT.CRON_DIR = os.path.join(self.tmp, "missing-cron.d")
        result = self.run_verb("cron.list")
        self.assertTrue(result["ok"])
        self.assertFalse(result["data"]["available"])
        self.assertEqual(result["data"]["managed"], [])

    def test_cron_set_creates_and_lists_entry(self) -> None:
        result = self.run_verb(
            "cron.set",
            {"name": "backup", "content": "# nightly\n17 3 * * * root /usr/local/bin/backup\n"},
        )
        self.assertTrue(result["ok"])
        path = os.path.join(self.cron_dir, "khc-backup")
        self.assertTrue(os.path.isfile(path))
        with open(path, encoding="utf-8") as handle:
            content = handle.read()
        self.assertIn("17 3 * * *", content)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)
        self.assertTrue(result["data"]["enabled"])

        listing = self.run_verb("cron.list")
        self.assertTrue(listing["ok"])
        self.assertTrue(listing["data"]["available"])
        managed = {entry["name"]: entry for entry in listing["data"]["managed"]}
        self.assertIn("backup", managed)
        self.assertTrue(managed["backup"]["enabled"])
        self.assertIn("17 3 * * * root /usr/local/bin/backup", managed["backup"]["lines"])

    def test_cron_set_toggle_and_rewrite(self) -> None:
        self.assertTrue(
            self.run_verb("cron.set", {"name": "sync", "content": "* * * * * root /bin/true\n"})["ok"]
        )
        disabled = self.run_verb("cron.set", {"name": "sync", "enabled": False})
        self.assertTrue(disabled["ok"])
        self.assertTrue(disabled["data"]["changed"])
        self.assertTrue(os.path.exists(os.path.join(self.cron_dir, "khc-sync.disabled")))
        self.assertFalse(os.path.exists(os.path.join(self.cron_dir, "khc-sync")))

        # 目标状态没变时 changed=False（幂等）
        again = self.run_verb("cron.set", {"name": "sync", "enabled": False})
        self.assertTrue(again["ok"])
        self.assertFalse(again["data"]["changed"])

        # 重新启用 + 覆盖内容会清掉 .disabled 残留
        updated = self.run_verb(
            "cron.set", {"name": "sync", "enabled": True, "content": "*/5 * * * * root /bin/true\n"}
        )
        self.assertTrue(updated["ok"])
        self.assertTrue(os.path.exists(os.path.join(self.cron_dir, "khc-sync")))
        self.assertFalse(os.path.exists(os.path.join(self.cron_dir, "khc-sync.disabled")))

    def test_cron_set_remove_is_idempotent(self) -> None:
        self.assertTrue(
            self.run_verb("cron.set", {"name": "tmp", "content": "* * * * * root /bin/true\n"})["ok"]
        )
        removed = self.run_verb("cron.set", {"name": "tmp", "remove": True})
        self.assertTrue(removed["ok"])
        self.assertEqual(removed["data"]["removedFiles"], ["khc-tmp"])
        again = self.run_verb("cron.set", {"name": "tmp", "remove": True})
        self.assertTrue(again["ok"])
        self.assertEqual(again["data"]["removedFiles"], [])

    def test_cron_set_validates_name_and_content(self) -> None:
        result = self.run_verb("cron.set", {"name": "bad/name", "content": "* * * * * root /bin/true\n"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("cron.set", {"name": "ok", "content": "# 只有注释\n"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("cron.set", {"name": "ok", "content": "* * * * * root /bin/true\x00\n"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("cron.set", {"name": "ok", "content": "x" * 600 + "\n"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
        result = self.run_verb("cron.set", {"name": "ok"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_BAD_REQUEST", "不存在时切换必须报错")

    def test_cron_set_rejects_special_and_unsafe_expressions(self) -> None:
        cases = {
            "@reboot root /bin/true": "@reboot",
            "* * * * * root /bin/true; reboot": "分隔符",
            "* * * * * root /bin/true && reboot": "分隔符",
            "* * * * * root /bin/true | logger": "分隔符",
            "* * * * * root echo $(date)": "分隔符",
            "60 * * * * root /bin/true": "时间字段",
            "* * * * * Root /bin/true": "用户",
            "* * * * root /bin/true": "5 段时间字段",
        }
        for content, marker in cases.items():
            with self.subTest(content=content):
                result = self.run_verb("cron.set", {"name": "unsafe", "content": content + "\n"})
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "E_BAD_REQUEST")
                self.assertIn(marker, result["error"]["message"])
        # 明确的区间/步长/列举仍接受
        ok = self.run_verb(
            "cron.set", {"name": "ok", "content": "0-30/5 1,13 1-7 * * root /bin/true\n"}
        )
        self.assertTrue(ok["ok"], ok)

    def test_cron_set_rejects_symlink(self) -> None:
        target = os.path.join(self.tmp, "payload")
        _write(target, "* * * * * root /bin/true\n")
        os.symlink(target, os.path.join(self.cron_dir, "khc-bad"))
        result = self.run_verb("cron.set", {"name": "bad", "remove": True})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "E_PROTECTED")

    def test_cron_list_separates_managed_and_foreign(self) -> None:
        _write(os.path.join(self.cron_dir, "khc-man"), "* * * * * root /bin/true\n")
        _write(os.path.join(self.cron_dir, "khc-off.disabled"), "* * * * * root /bin/true\n")
        _write(os.path.join(self.cron_dir, "sysstat"), "5 0 * * * root /usr/lib/sysstat/sadc\n")
        listing = self.run_verb("cron.list")
        self.assertTrue(listing["ok"])
        managed = {entry["name"]: entry for entry in listing["data"]["managed"]}
        self.assertEqual(set(managed), {"man", "off"})
        self.assertTrue(managed["man"]["enabled"])
        self.assertFalse(managed["off"]["enabled"])
        self.assertEqual(listing["data"]["unmanaged"], ["sysstat"])


# ===========================================================================
# 脚本：cleanup（删除节点/Peer 时的残留清理，走查 #4）
# ===========================================================================


class CleanupVerbTests(ScriptTestBase):
    """cleanup：幂等清理 + 回读校验 + cleaned/remaining 清单，部分失败不静默。"""

    def setUp(self) -> None:
        super().setUp()
        # 所有清理目标都落在临时前缀下（相对布局不变）。
        HOST_SCRIPT.CLEANUP_ROOT = self.tmp
        HOST_SCRIPT.SYSTEMD_UNIT_DIR = "/etc/systemd/system"
        self.wg_conf = os.path.join(self.tmp, "etc", "wireguard", "wg0.conf")
        self.caddy_dir = os.path.join(self.tmp, "etc", "caddy", "khc.d")
        self.unit_dir = os.path.join(self.tmp, "etc", "systemd", "system")
        self.opt_khc = os.path.join(self.tmp, "opt", "khc")
        self.etc_khc = os.path.join(self.tmp, "etc", "khc")
        # is-active：wg-quick@wg0 默认未运行；caddy 运行中（覆盖 reload 路径）。
        self.runner.on(
            "systemctl is-active",
            lambda argv, _inp: (0, "active\n", "") if argv[2] == "caddy" else (3, "inactive\n", ""),
        )

    def _run_cleanup(self) -> dict:
        return self.run_verb("cleanup")

    def test_cleanup_empty_machine_idempotent(self) -> None:
        for _ in range(2):
            result = self._run_cleanup()
            self.assertTrue(result["ok"])
            self.assertEqual(result["data"]["remaining"], [])
            self.assertIn("wg-conf", result["data"]["cleaned"])
            self.assertIn("wg-service", result["data"]["cleaned"])
            self.assertIn("caddy-khcd", result["data"]["cleaned"])
            self.assertIn("opt-khc", result["data"]["cleaned"])
            self.assertIn("etc-khc", result["data"]["cleaned"])

    def test_cleanup_removes_all_residuals_and_reloads_caddy(self) -> None:
        _write(self.wg_conf, "[Interface]\n")
        os.makedirs(self.caddy_dir, exist_ok=True)
        _write(os.path.join(self.caddy_dir, "site-a.conf"), "a\n")
        os.makedirs(self.unit_dir, exist_ok=True)
        _write(os.path.join(self.unit_dir, "khc-forward-web.service"), "[Unit]\n")
        _write(os.path.join(self.unit_dir, "khc-forward-db.service"), "[Unit]\n")
        _write(os.path.join(self.unit_dir, "foreign.service"), "[Unit]\n")
        os.makedirs(self.opt_khc, exist_ok=True)
        _write(os.path.join(self.opt_khc, "keep.txt"), "x\n")
        os.makedirs(self.etc_khc, exist_ok=True)

        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["remaining"], [])
        self.assertFalse(os.path.lexists(self.wg_conf))
        self.assertEqual(os.listdir(self.caddy_dir), [])
        self.assertFalse(os.path.lexists(os.path.join(self.unit_dir, "khc-forward-web.service")))
        self.assertFalse(os.path.lexists(os.path.join(self.unit_dir, "khc-forward.db.service")))
        self.assertTrue(os.path.lexists(os.path.join(self.unit_dir, "foreign.service")), "非 khc unit 不得删除")
        self.assertFalse(os.path.lexists(self.opt_khc))
        self.assertFalse(os.path.lexists(self.etc_khc))

        systemctl = self.runner.commands("systemctl")
        self.assertTrue(any("daemon-reload" in argv for argv in systemctl))
        self.assertTrue(any("reload" in argv and "caddy" in argv for argv in systemctl))
        self.assertTrue(any("stop" in argv and "wg-quick@wg0" in argv for argv in systemctl))
        wg_quick = self.runner.commands("wg-quick")
        self.assertTrue(any("down" in argv for argv in wg_quick))

        # 重复执行仍全绿（幂等），且不再触发 daemon-reload。
        calls_before = len(self.runner.calls)
        again = self._run_cleanup()
        self.assertTrue(again["ok"])
        self.assertEqual(again["data"]["remaining"], [])
        self.assertEqual(
            len([c for c in self.runner.calls[calls_before:] if "daemon-reload" in c["argv"]]),
            0,
        )

    def test_cleanup_reports_remaining_when_service_keeps_running(self) -> None:
        _write(self.wg_conf, "[Interface]\n")
        # wg-quick@wg0 停不下来（is-active 恒为 active）：conf 已删但服务残留要上报。
        self.runner.on(
            "systemctl is-active",
            lambda argv, _inp: (0, "active\n", "") if "wg-quick" in argv[2] else (3, "inactive\n", ""),
        )
        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        remaining = {item["item"]: item for item in result["data"]["remaining"]}
        self.assertIn("wg-service", remaining)
        self.assertIn("手工检查", remaining["wg-service"]["reason"])
        self.assertIn("wg-conf", result["data"]["cleaned"], "conf 删除成功不应被服务残留掩盖")

    def test_cleanup_caddy_reload_failure_reported(self) -> None:
        os.makedirs(self.caddy_dir, exist_ok=True)
        _write(os.path.join(self.caddy_dir, "site.conf"), "a\n")
        self.runner.on(
            "systemctl is-active",
            lambda argv, _inp: (0, "active\n", "") if argv[2] == "caddy" else (3, "inactive\n", ""),
        )
        self.runner.on("systemctl reload", lambda _argv, _inp: (1, "", "caddy reload boom"))
        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        remaining = {item["item"] for item in result["data"]["remaining"]}
        self.assertIn("caddy-reload", remaining)
        self.assertEqual(os.listdir(self.caddy_dir), [], "配置文件本身应已删除")

    # -- F-1：挂载点目录（Agent 沙箱 ReadWritePaths bind mount）不 rmdir、只清内容 --

    def _patch_busy_rmtree(self, busy_path: str) -> None:
        """模拟挂载点：目录本体 rmtree 必然 EBUSY（内核行为，与 ismount 判定无关）。"""

        self.addCleanup(setattr, HOST_SCRIPT, "_cleanup_shutil_rmtree", HOST_SCRIPT._cleanup_shutil_rmtree)
        original = HOST_SCRIPT._cleanup_shutil_rmtree

        def fake_rmtree(path):
            if path == busy_path:
                raise OSError(errno.EBUSY, "Device or resource busy", path)
            original(path)

        HOST_SCRIPT._cleanup_shutil_rmtree = fake_rmtree

    def test_cleanup_mount_point_contents_cleared_and_skipped(self) -> None:
        # 模拟 /opt/khc 是 ReadWritePaths bind mount：目录保留、内容清空、记入 skipped。
        self._patch_busy_rmtree(self.opt_khc)
        os.makedirs(self.opt_khc, exist_ok=True)
        _write(os.path.join(self.opt_khc, "keep.txt"), "x\n")
        os.makedirs(os.path.join(self.opt_khc, "sub"), exist_ok=True)
        _write(os.path.join(self.opt_khc, "sub", "deep.txt"), "y\n")
        os.makedirs(self.etc_khc, exist_ok=True)

        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["remaining"], [], "挂载点保留不算失败，不得阻断删除流程")
        skipped = {item["item"]: item["reason"] for item in result["data"]["skipped"]}
        self.assertIn("opt-khc", skipped)
        self.assertIn("EBUSY", skipped["opt-khc"])
        self.assertNotIn("opt-khc", result["data"]["cleaned"])
        self.assertTrue(os.path.isdir(self.opt_khc), "挂载点目录本身必须保留")
        self.assertEqual(os.listdir(self.opt_khc), [], "挂载点内容必须清空")
        self.assertFalse(os.path.lexists(self.etc_khc), "非挂载点目录仍正常删除")
        self.assertIn("etc-khc", result["data"]["cleaned"])

        # 幂等：重复执行不再报错、skipped 语义稳定。
        again = self._run_cleanup()
        self.assertTrue(again["ok"])
        self.assertEqual(again["data"]["remaining"], [])
        self.assertIn("opt-khc", {item["item"] for item in again["data"]["skipped"]})

    def test_cleanup_mount_point_partial_failure_reported(self) -> None:
        # 挂载点内容删不掉：明确上报 remaining，且不破坏其余清理项。
        # 不用 chmod 造 EACCES —— root 无视目录写权限，测试会假绿；改为让
        # opt-khc 下的 unlink 直接抛 EACCES，任何用户身份都能稳定复现。
        self._patch_busy_rmtree(self.opt_khc)
        os.makedirs(self.opt_khc, exist_ok=True)
        _write(os.path.join(self.opt_khc, "keep.txt"), "x\n")
        os.makedirs(self.etc_khc, exist_ok=True)

        real_unlink = os.unlink

        def deny_unlink(path, *args, **kwargs):
            if os.path.dirname(str(path)) == self.opt_khc:
                raise OSError(errno.EACCES, "Permission denied", path)
            return real_unlink(path, *args, **kwargs)

        with mock.patch("os.unlink", side_effect=deny_unlink):
            result = self._run_cleanup()

        self.assertTrue(result["ok"])
        remaining = {item["item"]: item["reason"] for item in result["data"]["remaining"]}
        self.assertIn("opt-khc", remaining)
        self.assertIn("EACCES", remaining["opt-khc"], "失败原因必须带 errno 便于定位")
        self.assertIn("etc-khc", result["data"]["cleaned"], "单项失败不得破坏其余清理项")
        self.assertFalse(os.path.lexists(self.etc_khc))

    # -- F-2：已确认的防火墙产物（khc-fw.service + table inet khc_fw + 状态文件） --

    def _setup_fw_artifacts(self) -> dict:
        unit_path = os.path.join(self.unit_dir, "khc-fw.service")
        _write(unit_path, "[Unit]\n")
        for name in ("fw.nft", "fw.backup.nft", "fw.state.json", "fw.state.backup.json"):
            _write(os.path.join(self.tmp, "etc", "khc-host", name), "x\n")
        table = {"exists": True}
        self.runner.on("nft list", lambda _argv, _inp: (0, "table inet khc_fw\n", "") if table["exists"] else (1, "", "No such file"))
        return table

    def test_cleanup_removes_confirmed_firewall_artifacts(self) -> None:
        table = self._setup_fw_artifacts()

        def delete_table(_argv, _inp):
            table["exists"] = False
            return 0, "", ""

        self.runner.on("nft delete", delete_table)
        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["remaining"], [])
        cleaned = set(result["data"]["cleaned"])
        for item in ("fw-unit", "fw-table", "fw-rules", "fw-backup", "fw-state", "fw-state-backup"):
            self.assertIn(item, cleaned)
        self.assertFalse(os.path.lexists(os.path.join(self.unit_dir, "khc-fw.service")))
        for name in ("fw.nft", "fw.backup.nft", "fw.state.json", "fw.state.backup.json"):
            self.assertFalse(os.path.lexists(os.path.join(self.tmp, "etc", "khc-host", name)))
        systemctl = self.runner.commands("systemctl")
        self.assertTrue(any("stop" in argv and "khc-fw.service" in argv for argv in systemctl))
        self.assertTrue(any("disable" in argv and "khc-fw.service" in argv for argv in systemctl))
        self.assertTrue(any("daemon-reload" in argv for argv in systemctl))

        # 幂等：表已不存在 -> 直接计为已清理，不再 daemon-reload。
        calls_before = len(self.runner.calls)
        again = self._run_cleanup()
        self.assertTrue(again["ok"])
        self.assertEqual(again["data"]["remaining"], [])
        self.assertIn("fw-table", again["data"]["cleaned"])
        self.assertEqual(
            len([c for c in self.runner.calls[calls_before:] if "daemon-reload" in c["argv"]]),
            0,
        )

    def test_cleanup_firewall_table_delete_failure_reported(self) -> None:
        self._setup_fw_artifacts()
        self.runner.on("nft delete", lambda _argv, _inp: (1, "", "nft delete boom"))
        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        remaining = {item["item"]: item["reason"] for item in result["data"]["remaining"]}
        self.assertIn("fw-table", remaining)
        self.assertIn("boom", remaining["fw-table"])
        self.assertIn("fw-unit", result["data"]["cleaned"], "表删除失败不得破坏其余清理项")
        self.assertFalse(os.path.lexists(os.path.join(self.unit_dir, "khc-fw.service")))

    def test_cleanup_covers_fw_state_dir_override(self) -> None:
        # Agent 调用（hub self）会把 STATE_DIR 覆盖到 agent 数据目录 fw-state：
        # 默认 /etc/khc-host 与 fw-state 两处布局的 fw 文件都要清掉。
        fw_state_dir = os.path.join(self.tmp, "var-lib", "fw-state")
        HOST_SCRIPT.STATE_DIR = fw_state_dir  # tearDown 经 SCRIPT_GLOBAL_NAMES 恢复
        table = {"exists": True}

        def nft_list(_argv, _inp):
            return (0, "table inet khc_fw\n", "") if table["exists"] else (1, "", "No such file")

        def nft_delete(_argv, _inp):
            table["exists"] = False
            return 0, "", ""

        self.runner.on("nft list", nft_list)
        self.runner.on("nft delete", nft_delete)
        # 两处都放置 fw 产物（模拟新旧两条使用路径都留过痕迹）
        _write(os.path.join(self.tmp, "etc", "khc-host", "fw.nft"), "default\n")
        for name in ("fw.nft", "fw.backup.nft", "fw.state.json", "fw.state.backup.json"):
            _write(os.path.join(fw_state_dir, name), "override\n")

        result = self._run_cleanup()
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["remaining"], [])
        cleaned = set(result["data"]["cleaned"])
        for item in ("fw-rules", "fw-backup", "fw-state", "fw-state-backup", "fw-table"):
            self.assertIn(item, cleaned)
        self.assertFalse(os.path.lexists(os.path.join(self.tmp, "etc", "khc-host", "fw.nft")))
        for name in ("fw.nft", "fw.backup.nft", "fw.state.json", "fw.state.backup.json"):
            self.assertFalse(os.path.lexists(os.path.join(fw_state_dir, name)))


if __name__ == "__main__":
    unittest.main()


class ProcessesSamplingWindowTests(ScriptTestBase):
    """采样窗口：100ms 目标 + 真实经过时间做分母（2026-11-16 U4）。

    背景：`processes` 之前固定睡 500ms，实测 518.7ms 里有 498ms 是这次等待，
    真实采集只占 17.6ms。窗口缩到 100ms 后，`sleep` 的 overshoot 占比变大，
    分母必须用真实经过时间，否则 CPU% 会系统性偏高。
    """

    def test_window_is_100ms(self) -> None:
        # 目标是 100ms（原 500ms）。真实耗时由 MONOTONIC 兜住，sleep 精度不影响结果。
        self.assertAlmostEqual(HOST_SCRIPT.PROCESS_CPU_SAMPLE_INTERVAL, 0.1)

    def test_denominator_uses_real_elapsed_not_fixed_interval(self) -> None:
        """实际经过 200ms（overshoot 100%）时，CPU% 应按 200ms 算而不是 100ms。

        单核跑满 200ms 的进程：若按 100ms 算会得出 200%（错），按真实 200ms 算才是 100%。
        """

        ticks = HOST_SCRIPT._clock_ticks()
        write_proc(self.proc_root, 7100, comm="busy", utime=100, stime=0, rss_pages=10)
        # 200ms 内跑满一个核
        full_200ms = int(round(ticks * 0.2))

        def advance(_seconds):
            bump_proc_cpu(self.proc_root, 7100, full_200ms)

        clock = iter([500.0, 500.2])  # 真实经过 200ms
        with mock.patch.object(HOST_SCRIPT, "SLEEP", side_effect=advance):
            with mock.patch.object(HOST_SCRIPT, "MONOTONIC", side_effect=lambda: next(clock)):
                result = self.run_verb("processes", {"sort": "cpu", "limit": 10})
        self.assertTrue(result["ok"])
        cpu = result["data"]["processes"][0]["cpu"]
        self.assertAlmostEqual(cpu, 100.0, delta=1.0)

    def test_too_short_window_reports_zero_not_garbage(self) -> None:
        """窗口小于下限时返回 0，而不是除以近 0 的分母得出荒谬数值。"""

        write_proc(self.proc_root, 7101, comm="x", utime=100, stime=0, rss_pages=10)

        def advance(_seconds):
            bump_proc_cpu(self.proc_root, 7101, 500)

        # 经过时间 0.0001s < MIN_CPU_SAMPLE_WINDOW
        clock = iter([800.0, 800.0001])
        with mock.patch.object(HOST_SCRIPT, "SLEEP", side_effect=advance):
            with mock.patch.object(HOST_SCRIPT, "MONOTONIC", side_effect=lambda: next(clock)):
                result = self.run_verb("processes", {"sort": "cpu", "limit": 10})
        self.assertTrue(result["ok"])
        # 采样被判无效 -> 所有进程 CPU 都是 0（不报假数）
        for row in result["data"]["processes"]:
            self.assertEqual(row["cpu"], 0.0)


class SnapshotProcessOrderTests(ScriptTestBase):
    """snapshot 里「先采进程再取 status」的顺序与耗时（2026-11-16 U4）。

    进程采样要睡一个 100ms 窗口，那段时间正好让 /proc/stat 累积增量，
    status 就能读到真实 CPU%，不必再等自己那 200ms。
    顺序反了的话 status 会拿到 null —— 这是静默退化，必须有测试挡住。
    """

    def test_processes_sampled_before_status(self) -> None:
        """collect_processes 必须在 status_verb 之前执行。"""

        order: list[str] = []
        original_collect = HOST_SCRIPT.collect_processes
        original_status = HOST_SCRIPT.status_verb

        def fake_collect(sort="cpu", limit=20):
            order.append("processes")
            return [{"pid": 1, "name": "x", "cpu": 0.0, "mem": 0, "user": "root", "cmdline": "x"}]

        def fake_status(params, args, **kwargs):
            order.append("status")
            # 断言调用方正确告知了「本次会另采进程」
            self.assertTrue(kwargs.get("wants_processes"))
            return {"ok": True, "data": {"cpu": {"usagePercent": 12.5}}}

        with mock.patch.object(HOST_SCRIPT, "collect_processes", side_effect=fake_collect):
            with mock.patch.object(HOST_SCRIPT, "status_verb", side_effect=fake_status):
                result = self.run_verb("snapshot", {"processes": True})
        self.assertTrue(result["ok"])
        self.assertEqual(order, ["processes", "status"], "必须先采进程，让它睡觉的时间成为 status 的 CPU 基线窗口")

    def test_no_processes_means_no_extra_work(self) -> None:
        """不要求进程时不调 collect_processes，也不返回 processes 字段。"""

        called = []
        original = HOST_SCRIPT.collect_processes

        def fake_collect(*a, **k):
            called.append(1)
            return []

        with mock.patch.object(HOST_SCRIPT, "collect_processes", side_effect=fake_collect):
            result = self.run_verb("snapshot", {})
        self.assertTrue(result["ok"])
        self.assertEqual(called, [])
        self.assertNotIn("processes", result["data"])

    def test_status_skips_its_own_sleep_when_processes_requested(self) -> None:
        """带进程时 status 不应再单独 sleep 200ms（那是重复等待）。"""

        sleeps: list[float] = []
        original_sleep = time.sleep

        def fake_sleep(seconds):
            sleeps.append(seconds)

        with mock.patch.object(time, "sleep", side_effect=fake_sleep):
            HOST_SCRIPT.status_verb({}, [], wants_processes=True)
        self.assertNotIn(HOST_SCRIPT.STATUS_CPU_BASELINE_SECONDS, sleeps)

    def test_status_still_sleeps_without_processes(self) -> None:
        """不带进程时 status 仍要自己等基线，否则 CPU% 恒为 null。

        用 mock 固定 ``_collect_ops_payload``（cpu 无基线）隔离真实采集：真实
        `systemctl` 子进程在等待输出时会调用 ``time.sleep(0.001)`` 轮询，那条
        sleep 会被同一 mock 记进来，导致断言失败（CI 无 systemd 时不触发）。
        """

        sleeps: list[float] = []

        def fake_sleep(seconds):
            sleeps.append(seconds)

        with mock.patch.object(
            HOST_SCRIPT, "_collect_ops_payload", return_value={"cpu": {"usagePercent": None}}
        ), mock.patch.object(time, "sleep", side_effect=fake_sleep):
            HOST_SCRIPT.status_verb({}, [], wants_processes=False)
        self.assertIn(
            HOST_SCRIPT.STATUS_CPU_BASELINE_SECONDS,
            sleeps,
            "无缓存基线时必须用约定的基线等待",
        )

    # -- logs.security -------------------------------------------------------
    def test_analyze_ssh_security_lines_counts_top_ips_and_thresholds(self) -> None:
        # pam_unix 与后续 Failed password 同源不重复计数；用户名与敏感词不回显
        below = [
            "error: kex_exchange_identification: read: Connection reset by peer",
            "Connection reset by 198.51.100.1 port 10001",
            "pam_unix(sshd:auth): authentication failure; logname= uid=0 rhost=2001:db8::2 user=secretuser",
            "Failed password for invalid user secretuser from 2001:db8::2 port 2222 ssh2",
            "Failed password for invalid user other from not-an-ip port 2222 ssh2",
            "Invalid user root from 203.0.113.9 port 3333",
            "error: beginning MaxStartups throttling",
        ]
        # 共 1 + 1 + 1 + 1 + 1 = 5 (< 50 -> none)
        res_none = HOST_SCRIPT.analyze_ssh_security_lines(below)
        self.assertEqual(res_none["level"], "none")
        self.assertEqual(res_none["ssh"]["total"], 5)
        self.assertEqual(res_none["ssh"]["handshakeErrors"], 1)
        self.assertEqual(res_none["ssh"]["authFailures"], 3)
        self.assertEqual(res_none["ssh"]["throttled"], 1)
        self.assertEqual(res_none["ssh"]["capped"], False)
        self.assertNotIn("secretuser", json.dumps(res_none))
        ips = {item["ip"]: item["count"] for item in res_none["ssh"]["topIps"]}
        self.assertEqual(ips, {"198.51.100.1": 1, "2001:db8::2": 1, "203.0.113.9": 1})

        # 边界值：49 -> none；50 -> warn；500 -> high；2000 行 -> capped=True
        self.assertEqual(
            HOST_SCRIPT.analyze_ssh_security_lines(
                ["Failed password for ubuntu from 198.51.100.2 port 1000 ssh2"] * 49
            )["level"],
            "none",
        )
        self.assertEqual(
            HOST_SCRIPT.analyze_ssh_security_lines(
                ["Failed password for ubuntu from 198.51.100.2 port 1000 ssh2"] * 50
            )["level"],
            "warn",
        )
        res_high = HOST_SCRIPT.analyze_ssh_security_lines(
            ["error: beginning MaxStartups throttling"] * 500
        )
        self.assertEqual(res_high["level"], "high")
        self.assertFalse(res_high["ssh"]["capped"])

        # Top 5 排序截取 + 2000 行上限 capped=True
        many = []
        for idx in range(7):
            many.extend(
                [f"Connection closed by authenticating user x 198.51.100.{idx + 1} port 4444 [preauth]"]
                * (10 + idx)
            )
        many.extend(["unrelated sshd noise line"] * (2000 - len(many)))
        res_capped = HOST_SCRIPT.analyze_ssh_security_lines(many)
        self.assertTrue(res_capped["ssh"]["capped"])
        self.assertEqual(len(res_capped["ssh"]["topIps"]), 5)
        self.assertEqual(res_capped["ssh"]["topIps"][0], {"ip": "198.51.100.7", "count": 16})

    def test_logs_security_verb_is_readonly_and_handles_journalctl_failure(self) -> None:
        self.assertIn("logs.security", HOST_SCRIPT.PUBLIC_VERBS)
        self.assertNotIn("logs.security", HOST_SCRIPT.WRITE_VERBS)
        self.assertIn("logs.security", ADAPTER_MODULE.peer_allowed_verbs(HOST_SCRIPT))

        lines = "\n".join(
            [
                "error: kex_exchange_identification: read: Connection reset by peer",
                "Connection reset by 198.51.100.88 port 50000",
            ]
            * 25
        )
        self.runner.on("journalctl", lambda argv, input_text: (0, lines, ""))
        res = self.run_verb("logs.security")
        self.assertTrue(res["ok"])
        self.assertTrue(res["data"]["available"])
        self.assertEqual(res["data"]["ssh"]["handshakeErrors"], 25)
        self.assertEqual(res["data"]["ssh"]["topIps"], [{"ip": "198.51.100.88", "count": 25}])
        j_cmd = self.runner.commands("journalctl")[-1]
        self.assertIn("SYSLOG_IDENTIFIER=sshd", j_cmd)
        self.assertIn("2000", j_cmd)

        # non-root 也可调用只读动词；journalctl 失败时安全降级 available=False
        self.runner.on("journalctl", lambda argv, input_text: (1, "", "journal unavailable"))
        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            fail_res = self.run_verb("logs.security")
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertTrue(fail_res["ok"])
        self.assertFalse(fail_res["data"]["available"])
        self.assertEqual(fail_res["data"]["level"], "none")
        self.assertEqual(fail_res["data"]["ssh"]["total"], 0)

    # -- tune.* --------------------------------------------------------------
    def _seed_tune_proc(
        self,
        *,
        mem_total_kb: int = 1024 * 1024,
        swap_total_kb: int = 0,
        swap_free_kb: int = 0,
        swaps_rows: list[str] | None = None,
        swappiness: int = 60,
        bbr_available: str = "reno cubic bbr",
        bbr_current: str = "cubic",
        qdisc: str = "fq_codel",
        root_fs: str = "ext4",
    ) -> None:
        _write(
            os.path.join(self.proc_root, "meminfo"),
            f"MemTotal:       {mem_total_kb} kB\n"
            f"MemFree:         200000 kB\n"
            f"MemAvailable:    600000 kB\n"
            f"SwapTotal:      {swap_total_kb} kB\n"
            f"SwapFree:       {swap_free_kb} kB\n",
        )
        header = "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n"
        _write(os.path.join(self.proc_root, "swaps"), header + "".join(swaps_rows or []))
        _write(os.path.join(self.proc_root, "sys", "vm", "swappiness"), f"{swappiness}\n")
        _write(
            os.path.join(self.proc_root, "sys", "net", "ipv4", "tcp_available_congestion_control"),
            f"{bbr_available}\n",
        )
        _write(
            os.path.join(self.proc_root, "sys", "net", "ipv4", "tcp_congestion_control"),
            f"{bbr_current}\n",
        )
        _write(os.path.join(self.proc_root, "sys", "net", "core", "default_qdisc"), f"{qdisc}\n")
        _write(
            os.path.join(self.proc_root, "mounts"),
            f"/dev/vda1 / {root_fs} rw,relatime 0 0\n",
        )

    def test_tune_status_collects_swap_bbr_journal_and_apt(self) -> None:
        self.assertIn("tune.status", HOST_SCRIPT.PUBLIC_VERBS)
        self.assertNotIn("tune.status", HOST_SCRIPT.WRITE_VERBS)
        self.assertIn("tune.status", ADAPTER_MODULE.peer_allowed_verbs(HOST_SCRIPT))

        self._seed_tune_proc(
            swap_total_kb=2 * 1024 * 1024,
            swap_free_kb=1536 * 1024,
            swaps_rows=[f"{HOST_SCRIPT.SWAPFILE_PATH}                               file\t\t2097148\t\t524288\t\t-2\n"],
            bbr_current="bbr",
            qdisc="fq",
        )
        _write(os.path.join(self.etc_root, "fstab"), f"{HOST_SCRIPT.SWAPFILE_PATH} none swap sw 0 0 # khc-managed-swap\n")
        _write(
            os.path.join(self.etc_root, "systemd", "journald.conf.d", "99-khc.conf"),
            "[Journal]\nSystemMaxUse=100M\n",
        )
        with open(os.path.join(HOST_SCRIPT.APT_CACHE_DIR, "caddy.deb"), "wb") as handle:
            handle.write(b"x" * 2048)
        self.runner.on("journalctl", lambda argv, _: (0, "Archived and active journals take up 128.0M in the file system.\n", ""))

        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            res = self.run_verb("tune.status")
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertTrue(res["ok"])
        data = res["data"]
        self.assertTrue(data["swap"]["active"])
        self.assertTrue(data["swap"]["managed"])
        self.assertFalse(data["swap"]["external"])
        self.assertEqual(data["swap"]["totalBytes"], 2 * 1024 ** 3)
        self.assertTrue(data["bbr"]["supported"])
        self.assertTrue(data["bbr"]["enabled"])
        self.assertTrue(data["journal"]["available"])
        self.assertEqual(data["journal"]["usedBytes"], 128 * 1024 ** 2)
        self.assertEqual(data["journal"]["maxUse"], "100M")
        self.assertTrue(data["journal"]["managed"])
        self.assertTrue(data["apt"]["available"])
        self.assertEqual(data["apt"]["cacheBytes"], 2048)

    def test_tune_swap_create_and_remove_idempotent(self) -> None:
        self._seed_tune_proc()
        _write(os.path.join(self.etc_root, "fstab"), "UUID=abc / ext4 defaults 0 1\n")

        def on_swapon(argv, _):
            # 模拟 swapon 生效，更新 /proc/meminfo 与 /proc/swaps
            self._seed_tune_proc(
                swap_total_kb=2 * 1024 * 1024,
                swap_free_kb=2 * 1024 * 1024,
                swaps_rows=[f"{HOST_SCRIPT.SWAPFILE_PATH} file 2097148 0 -2\n"],
                swappiness=10,
            )
            return 0, "", ""

        def on_swapoff(argv, _):
            self._seed_tune_proc(swap_total_kb=0, swap_free_kb=0, swaps_rows=[], swappiness=10)
            return 0, "", ""

        self.runner.on("swapon", on_swapon)
        self.runner.on("swapoff", on_swapoff)

        res = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertTrue(res["ok"])
        self.assertEqual(res["data"]["sizeGb"], 2)
        self.assertTrue(res["data"]["swap"]["active"])
        self.assertTrue(res["data"]["swap"]["managed"])
        self.assertEqual(self.runner.commands("fallocate")[-1], ["fallocate", "-l", "2G", HOST_SCRIPT.SWAPFILE_PATH])
        self.assertEqual(self.runner.commands("chmod")[-1], ["chmod", "0600", HOST_SCRIPT.SWAPFILE_PATH])
        self.assertEqual(self.runner.commands("mkswap")[-1], ["mkswap", HOST_SCRIPT.SWAPFILE_PATH])
        fstab_text = read_text(os.path.join(self.etc_root, "fstab"))
        self.assertIn("UUID=abc / ext4 defaults 0 1", fstab_text)
        self.assertIn(f"{HOST_SCRIPT.SWAPFILE_PATH} none swap sw 0 0 # khc-managed-swap", fstab_text)
        self.assertEqual(
            read_text(os.path.join(self.etc_root, "sysctl.d", "99-khc-swap.conf")),
            "vm.swappiness = 10\n",
        )

        # 关闭并清理（幂等）
        rem = self.run_verb("tune.swap", {"action": "remove"})
        self.assertTrue(rem["ok"])
        self.assertFalse(rem["data"]["swap"]["active"])
        self.assertNotIn("# khc-managed-swap", read_text(os.path.join(self.etc_root, "fstab")))
        self.assertFalse(os.path.exists(os.path.join(self.etc_root, "sysctl.d", "99-khc-swap.conf")))

        # 重复 remove 仍成功（幂等）
        rem_again = self.run_verb("tune.swap", {"action": "remove"})
        self.assertTrue(rem_again["ok"])

    def test_tune_swap_guards_conflict_disk_btrfs_zram_and_symlink(self) -> None:
        # 1) 非法档位
        self._seed_tune_proc()
        bad = self.run_verb("tune.swap", {"action": "create", "sizeGb": 8})
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["error"]["code"], "E_BAD_REQUEST")

        # 2) 已有外部 zram / 分区：拒绝创建与删除
        self._seed_tune_proc(
            swap_total_kb=512 * 1024,
            swap_free_kb=512 * 1024,
            swaps_rows=["/dev/zram0 partition 524284 0 100\n"],
        )
        dup = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertFalse(dup["ok"])
        self.assertEqual(dup["error"]["code"], "E_CONFLICT")
        prot = self.run_verb("tune.swap", {"action": "remove"})
        self.assertFalse(prot["ok"])
        self.assertEqual(prot["error"]["code"], "E_PROTECTED")

        # 3) 根分区剩余空间不足（需 sizeGb + 1 GiB）
        self._seed_tune_proc()
        HOST_SCRIPT.DISK_FREE_OVERRIDE = 2 * 1024 ** 3
        low_disk = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertFalse(low_disk["ok"])
        self.assertEqual(low_disk["error"]["code"], "E_INVALID")
        HOST_SCRIPT.DISK_FREE_OVERRIDE = 20 * 1024 ** 3

        # 4) Btrfs 走 truncate + chattr +C + dd
        self._seed_tune_proc(root_fs="btrfs")
        _write(os.path.join(self.etc_root, "fstab"), "UUID=abc / btrfs defaults 0 1\n")
        btrfs_ok = self.run_verb("tune.swap", {"action": "create", "sizeGb": 1})
        self.assertTrue(btrfs_ok["ok"])
        self.assertEqual(self.runner.commands("chattr")[-1], ["chattr", "+C", HOST_SCRIPT.SWAPFILE_PATH])
        self.assertIn("count=1024", self.runner.commands("dd")[-1])

        # 5) swapon 失败返回 E_UNSUPPORTED
        self._seed_tune_proc()
        self.runner.on("swapon", lambda argv, _: (1, "", "Operation not permitted"))
        fail_swapon = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertFalse(fail_swapon["ok"])
        self.assertEqual(fail_swapon["error"]["code"], "E_UNSUPPORTED")

        # 6) 符号链接保护
        target = os.path.join(self.tmp, "real-file")
        _write(target, "keep")
        os.symlink(target, HOST_SCRIPT.SWAPFILE_PATH)
        sym = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertFalse(sym["ok"])
        self.assertEqual(sym["error"]["code"], "E_PROTECTED")

    def test_tune_swap_fstab_unsafe_aborts_before_allocation(self) -> None:
        fstab = os.path.join(self.etc_root, "fstab")
        cases = {
            "missing": None,
            "empty": b"  \n",
            "non-utf8": b"UUID=abc / ext4 defaults 0 1 # \xff\n",
        }
        for name, raw in cases.items():
            with self.subTest(name):
                self._seed_tune_proc()
                if os.path.lexists(fstab):
                    os.unlink(fstab)
                if raw is not None:
                    with open(fstab, "wb") as handle:
                        handle.write(raw)
                calls_before = len(self.runner.calls)
                res = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
                self.assertFalse(res["ok"])
                self.assertEqual(res["error"]["code"], "E_UNSUPPORTED")
                new_cmds = [os.path.basename(c["argv"][0]) for c in self.runner.calls[calls_before:]]
                for cmd in ("fallocate", "dd", "mkswap", "swapon"):
                    self.assertNotIn(cmd, new_cmds)
                if raw is not None:
                    with open(fstab, "rb") as handle:
                        self.assertEqual(handle.read(), raw)

    def test_tune_swap_fstab_read_error_never_truncates(self) -> None:
        self._seed_tune_proc()
        fstab = os.path.join(self.etc_root, "fstab")
        _write(fstab, "UUID=abc / ext4 defaults 0 1\n")
        real_open = open

        def failing_open(path, *args, **kwargs):
            if os.path.abspath(str(path)) == os.path.abspath(fstab) and "rb" in (args[:1] or (kwargs.get("mode", ""),)):
                raise PermissionError(13, "denied")
            return real_open(path, *args, **kwargs)

        import builtins

        builtins.open = failing_open
        try:
            res = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        finally:
            builtins.open = real_open
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"]["code"], "E_IO")
        self.assertEqual(read_text(fstab), "UUID=abc / ext4 defaults 0 1\n")
        self.assertEqual(self.runner.commands("fallocate"), [])

    def test_tune_swap_fstab_backup_and_verify_rollback(self) -> None:
        self._seed_tune_proc()
        fstab = os.path.join(self.etc_root, "fstab")
        original = "# comment\nUUID=abc / ext4 defaults 0 1\n"
        _write(fstab, original)
        verify_calls = {"n": 0}

        def on_findmnt(argv, _):
            verify_calls["n"] += 1
            # 第一次校验原文通过，第二次校验新文失败 -> 应恢复原文并回滚 swapon
            return (0, "", "") if verify_calls["n"] == 1 else (1, "", "parse error")

        self.runner.on("findmnt", on_findmnt)
        res = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"]["code"], "E_IO")
        self.assertEqual(read_text(fstab), original)
        self.assertEqual(read_text(fstab + ".khc-bak"), original)
        self.assertTrue(self.runner.commands("swapoff"))
        self.assertFalse(os.path.exists(HOST_SCRIPT.SWAPFILE_PATH))

        # 原文本身就不通过 findmnt 时不以校验结果回滚（不让既有问题挡住操作）
        self.runner.on("findmnt", lambda argv, _: (1, "", "already broken"))
        ok_res = self.run_verb("tune.swap", {"action": "create", "sizeGb": 2})
        self.assertTrue(ok_res["ok"])
        self.assertIn("UUID=abc / ext4 defaults 0 1", read_text(fstab))
        self.assertIn("# comment", read_text(fstab))
        self.assertIn("# khc-managed-swap", read_text(fstab))

    def test_tune_swap_remove_refuses_when_memory_cannot_absorb_swap(self) -> None:
        swap_row = f"{HOST_SCRIPT.SWAPFILE_PATH} file 2097148 614400 -2\n"  # 已用 600 MB
        self._seed_tune_proc(
            swap_total_kb=2 * 1024 * 1024,
            swap_free_kb=2 * 1024 * 1024 - 614400,
            swaps_rows=[swap_row],
        )
        meminfo = os.path.join(self.proc_root, "meminfo")
        text = read_text(meminfo).replace("MemAvailable:    600000 kB", "MemAvailable:    307200 kB")
        _write(meminfo, text)
        fstab = os.path.join(self.etc_root, "fstab")
        _write(fstab, f"UUID=abc / ext4 defaults 0 1\n{HOST_SCRIPT.SWAPFILE_PATH} none swap sw 0 0 # khc-managed-swap\n")
        res = self.run_verb("tune.swap", {"action": "remove"})
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"]["code"], "E_CONFLICT")
        self.assertEqual(self.runner.commands("swapoff"), [])
        self.assertIn("# khc-managed-swap", read_text(fstab))

        # 可用内存充足（1 GB 可用 − 600 MB 已用 ≥ 256 MB）时允许关闭
        _write(meminfo, text.replace("MemAvailable:    307200 kB", "MemAvailable:    1048576 kB"))
        self.runner.on(
            "swapoff",
            lambda argv, _: (self._seed_tune_proc(swap_total_kb=0, swap_free_kb=0, swaps_rows=[]), (0, "", ""))[1],
        )
        ok_res = self.run_verb("tune.swap", {"action": "remove"})
        self.assertTrue(ok_res["ok"])
        self.assertNotIn("# khc-managed-swap", read_text(fstab))
        self.assertIn("UUID=abc / ext4 defaults 0 1", read_text(fstab))

    def test_tune_journal_skips_restart_when_dropin_unchanged(self) -> None:
        self._seed_tune_proc()
        self.runner.on("journalctl", lambda argv, _: (0, "Archived and active journals take up 64.0M in the file system.\n", ""))
        first = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 100})
        self.assertTrue(first["ok"])
        restarts = [c for c in self.runner.commands("systemctl") if "restart" in c]
        self.assertEqual(len(restarts), 1)
        second = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 100})
        self.assertTrue(second["ok"])
        restarts = [c for c in self.runner.commands("systemctl") if "restart" in c]
        self.assertEqual(len(restarts), 1)
        third = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 200})
        self.assertTrue(third["ok"])
        restarts = [c for c in self.runner.commands("systemctl") if "restart" in c]
        self.assertEqual(len(restarts), 2)

    def test_tune_bbr_journal_and_apt_clean(self) -> None:
        # BBR 不支持 -> E_UNSUPPORTED
        self._seed_tune_proc(bbr_available="reno cubic", bbr_current="cubic")
        unsup = self.run_verb("tune.bbr", {"enabled": True})
        self.assertFalse(unsup["ok"])
        self.assertEqual(unsup["error"]["code"], "E_UNSUPPORTED")

        # BBR 支持 -> 开启 + 关闭
        self._seed_tune_proc(bbr_available="reno cubic bbr", bbr_current="cubic")
        on = self.run_verb("tune.bbr", {"enabled": True})
        self.assertTrue(on["ok"])
        bbr_conf = os.path.join(self.etc_root, "sysctl.d", "99-khc-bbr.conf")
        self.assertIn("tcp_congestion_control = bbr", read_text(bbr_conf))
        off = self.run_verb("tune.bbr", {"enabled": False})
        self.assertTrue(off["ok"])
        self.assertFalse(os.path.exists(bbr_conf))
        self.assertIn("net.ipv4.tcp_congestion_control=cubic", self.runner.commands("sysctl")[-1])

        # journald 写 drop-in、重启并 vacuum
        sizes = iter(["320.0M", "64.0M"])
        self.runner.on("journalctl", lambda argv, _: (0, f"take up {next(sizes, '64.0M')}\n", ""))
        jres = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 100})
        self.assertTrue(jres["ok"])
        self.assertEqual(jres["data"]["beforeBytes"], 320 * 1024 ** 2)
        self.assertEqual(jres["data"]["afterBytes"], 64 * 1024 ** 2)
        self.assertEqual(
            read_text(os.path.join(self.etc_root, "systemd", "journald.conf.d", "99-khc.conf")),
            "[Journal]\nSystemMaxUse=100M\n",
        )
        self.assertEqual(self.runner.commands("systemctl")[-1], ["systemctl", "restart", "systemd-journald"])
        self.assertIn(["journalctl", "--vacuum-size=100M"], self.runner.commands("journalctl"))

        # APT clean + 无 apt 时拒绝
        deb = os.path.join(HOST_SCRIPT.APT_CACHE_DIR, "foo.deb")
        with open(deb, "wb") as handle:
            handle.write(b"a" * 4096)

        def on_apt(argv, _):
            if len(argv) > 1 and argv[1] == "clean" and os.path.exists(deb):
                os.unlink(deb)
            return 0, "", ""

        self.runner.on("apt-get", on_apt)
        ares = self.run_verb("tune.apt-clean")
        self.assertTrue(ares["ok"])
        self.assertEqual(ares["data"]["freedBytes"], 4096)

        HOST_SCRIPT.APT_AVAILABLE = False
        no_apt = self.run_verb("tune.apt-clean")
        self.assertFalse(no_apt["ok"])
        self.assertEqual(no_apt["error"]["code"], "E_UNSUPPORTED")

    def test_tune_write_verbs_require_root_peer_guard_and_systemd_run(self) -> None:
        self._seed_tune_proc()
        # 非 root 拒绝写动词
        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            denied = self.run_verb("tune.bbr", {"enabled": True})
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertFalse(denied["ok"])
        self.assertEqual(denied["error"]["code"], "E_NO_PRIV")

        # 适配器侧：全部 write tune.* 均需写锁、Peer 放行（2026-11-30），call_task 用 TASK_TIMEOUT
        adapter = HostOps()
        for verb in ("tune.swap", "tune.bbr", "tune.journal-vacuum", "tune.apt-clean"):
            self.assertIn(verb, PEER_SAFE_WRITE_VERBS)
            self.assertTrue(adapter.is_write("call_task", {"params": {"verb": verb}}, {"write": True}))
        self.assertFalse(adapter.is_write("call", {"params": {"verb": "tune.status"}}, {"write": True}))

        with tempfile.TemporaryDirectory() as tmp_ctx:
            runner = FakeRunner()
            paths = make_paths(tmp_ctx)
            ctx = Ctx(paths, command_runner=runner)
            peer_cfg = {
                "hubWgIp": "10.8.0.1",
                "hubId": "hub-1",
                "peers": {
                    "p1": {
                        "enabled": True,
                        "host": "10.8.0.2",
                        "port": 22,
                        "user": "khcops",
                        "hostKey": PUB_A,
                    }
                },
            }
            out = adapter.action_call_task(
                ctx,
                {"params": {"target": "p1", "verb": "tune.swap", "params": {"action": "create"}}, "config": peer_cfg},
            )
            # 2026-11-30 起 Peer 放行 tune.*：不应再被 Hub 侧收窄拒绝（是否成功取决于 Peer 侧执行）
            self.assertNotEqual((out.get("error") or {}).get("code"), "E_PEER_FORBIDDEN")

        # TUNE_USE_SYSTEMD_RUN=True 时走 systemd-run 沙箱逃逸
        HOST_SCRIPT.TUNE_USE_SYSTEMD_RUN = True
        self._seed_tune_proc(bbr_available="reno cubic bbr", bbr_current="cubic")
        sys_res = self.run_verb("tune.bbr", {"enabled": True})
        self.assertTrue(sys_res["ok"])
        systemd_cmds = self.runner.commands("systemd-run")
        self.assertTrue(any("sysctl" in cmd for cmd in systemd_cmds))

    # -- svc.slim-list / svc.disable / svc.enable ----------------------------
    @staticmethod
    def _systemctl_show_output(records: list[dict[str, str]]) -> str:
        blocks = []
        for rec in records:
            lines = [f"{k}={v}" for k, v in rec.items()]
            blocks.append("\n".join(lines))
        return "\n\n".join(blocks) + "\n"

    def test_svc_slim_list_only_returns_present_whitelist_sorted_and_checks_snapd(self) -> None:
        self.assertIn("svc.slim-list", HOST_SCRIPT.PUBLIC_VERBS)
        self.assertNotIn("svc.slim-list", HOST_SCRIPT.WRITE_VERBS)
        self.assertIn("svc.slim-list", ADAPTER_MODULE.peer_allowed_verbs(HOST_SCRIPT))

        show_out = self._systemctl_show_output(
            [
                {
                    "Id": "ModemManager.service",
                    "LoadState": "loaded",
                    "ActiveState": "active",
                    "SubState": "running",
                    "UnitFileState": "enabled",
                    "MemoryCurrent": str(18 * 1024 * 1024),
                    "Description": "Modem Manager",
                },
                {
                    "Id": "udisks2.service",
                    "LoadState": "not-found",
                    "ActiveState": "inactive",
                    "SubState": "dead",
                    "UnitFileState": "",
                    "MemoryCurrent": "[not set]",
                    "Description": "",
                },
                {
                    "Id": "avahi-daemon.service",
                    "LoadState": "loaded",
                    "ActiveState": "inactive",
                    "SubState": "dead",
                    "UnitFileState": "disabled",
                    "MemoryCurrent": str((1 << 64) - 1),
                    "Description": "Avahi mDNS",
                },
                {
                    "Id": "avahi-daemon.socket",
                    "LoadState": "loaded",
                    "ActiveState": "inactive",
                    "SubState": "dead",
                    "UnitFileState": "disabled",
                    "MemoryCurrent": "[not set]",
                    "Description": "Avahi mDNS Socket",
                },
                {
                    "Id": "snapd.service",
                    "LoadState": "loaded",
                    "ActiveState": "active",
                    "SubState": "running",
                    "UnitFileState": "enabled",
                    "MemoryCurrent": str(96 * 1024 * 1024),
                    "Description": "Snap Daemon",
                },
            ]
        )
        self.runner.on("systemctl show", lambda argv, _: (0, show_out, ""))
        self.runner.on("snap list", lambda argv, _: (0, "Name Version Rev\noracle-cloud-agent 1.0 10\n", ""))

        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            res = self.run_verb("svc.slim-list")
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertTrue(res["ok"])
        services = res["data"]["services"]
        # 仅返回本机存在的三项，按 running -> memory 降序排列
        self.assertEqual([s["id"] for s in services], ["snapd", "ModemManager", "avahi"])
        self.assertTrue(services[0]["blocked"])
        self.assertIn("oracle-cloud-agent", services[0]["blockedReason"])
        self.assertEqual(services[1]["memoryBytes"], 18 * 1024 * 1024)
        self.assertFalse(services[1]["blocked"])
        # avahi 已停用且 Sentinel (UINT64_MAX) 被忽略为 None
        self.assertIsNone(services[2]["memoryBytes"])
        self.assertFalse(services[2]["running"])
        self.assertEqual(services[2]["units"], ["avahi-daemon.service", "avahi-daemon.socket"])

        # snap list 失败时保守拦截 snapd
        self.runner.on("snap list", lambda argv, _: (1, "", "dbus error"))
        res_err = self.run_verb("svc.slim-list")
        self.assertTrue(res_err["ok"])
        snap_entry = next(item for item in res_err["data"]["services"] if item["id"] == "snapd")
        self.assertTrue(snap_entry["blocked"])


    def test_svc_slim_list_does_not_wake_inactive_snapd(self) -> None:
        show_out = self._systemctl_show_output(
            [
                {
                    "Id": "snapd.service",
                    "LoadState": "loaded",
                    "ActiveState": "inactive",
                    "SubState": "dead",
                    "UnitFileState": "disabled",
                    "MemoryCurrent": "[not set]",
                    "Description": "Snap Daemon",
                },
            ]
        )
        self.runner.on("systemctl show", lambda argv, _: (0, show_out, ""))
        snaps_dir = os.path.join(self.tmp, "snapd-snaps")
        os.makedirs(snaps_dir)
        saved = HOST_SCRIPT.SNAPD_SNAPS_DIR
        HOST_SCRIPT.SNAPD_SNAPS_DIR = snaps_dir
        try:
            HOST_SCRIPT.ROOT_OVERRIDE = False
            try:
                empty = self.run_verb("svc.slim-list")
                _write(os.path.join(snaps_dir, "lxd_123.snap"), "x")
                withsnap = self.run_verb("svc.slim-list")
            finally:
                HOST_SCRIPT.ROOT_OVERRIDE = True
        finally:
            HOST_SCRIPT.SNAPD_SNAPS_DIR = saved
        self.assertEqual(self.runner.commands("snap"), [])
        self.assertFalse(empty["data"]["services"][0]["blocked"])
        self.assertTrue(withsnap["data"]["services"][0]["blocked"])
        self.assertIn("lxd", withsnap["data"]["services"][0]["blockedReason"])

    def test_svc_disable_enable_whitelist_group_snapd_and_guards(self) -> None:
        # 1) 非白名单关键系统/应用服务一律 E_PROTECTED
        for protected in (
            "sshd.service",
            "multipathd.service",
            "unattended-upgrades.service",
            "caddy.service",
            "systemd-journald.service",
        ):
            r1 = self.run_verb("svc.disable", {"unit": protected})
            r2 = self.run_verb("svc.enable", {"unit": protected})
            self.assertFalse(r1["ok"])
            self.assertEqual(r1["error"]["code"], "E_PROTECTED", protected)
            self.assertFalse(r2["ok"])
            self.assertEqual(r2["error"]["code"], "E_PROTECTED", protected)

        # 2) snapd 有 snap 应用时拒绝停用
        self.runner.on("snap list", lambda argv, _: (0, "Name Version\ncore22 1\n", ""))
        snap_deny = self.run_verb("svc.disable", {"unit": "snapd.service"})
        self.assertFalse(snap_deny["ok"])
        self.assertEqual(snap_deny["error"]["code"], "E_PROTECTED")

        # 3) 成组单元 disable --now / enable --now（avahi-daemon.service + socket），支持 systemd-run
        state = {"active": "active", "sub": "running", "enabled": "enabled"}

        def on_systemctl(argv, _):
            if len(argv) > 1 and argv[1] == "show":
                out = self._systemctl_show_output(
                    [
                        {
                            "Id": "avahi-daemon.service",
                            "LoadState": "loaded",
                            "ActiveState": state["active"],
                            "SubState": state["sub"],
                            "UnitFileState": state["enabled"],
                            "MemoryCurrent": "1048576",
                            "Description": "Avahi",
                        },
                        {
                            "Id": "avahi-daemon.socket",
                            "LoadState": "loaded",
                            "ActiveState": state["active"],
                            "SubState": "listening" if state["active"] == "active" else "dead",
                            "UnitFileState": state["enabled"],
                            "MemoryCurrent": "[not set]",
                            "Description": "Avahi Socket",
                        },
                    ]
                )
                return 0, out, ""
            if len(argv) > 1 and argv[1] == "disable":
                state.update({"active": "inactive", "sub": "dead", "enabled": "disabled"})
                return 0, "", ""
            if len(argv) > 1 and argv[1] == "enable":
                state.update({"active": "active", "sub": "running", "enabled": "enabled"})
                return 0, "", ""
            return 0, "", ""

        self.runner.on("systemctl", on_systemctl)
        dis = self.run_verb("svc.disable", {"unit": "avahi-daemon.service"})
        self.assertTrue(dis["ok"])
        self.assertFalse(dis["data"]["running"])
        self.assertEqual(
            self.runner.commands("systemctl")[-2],
            ["systemctl", "disable", "--now", "avahi-daemon.service", "avahi-daemon.socket"],
        )

        # 走 systemd-run enable --now 恢复
        self.runner.on(
            "systemd-run",
            lambda argv, inp: on_systemctl(argv[argv.index("systemctl") :], inp) if "systemctl" in argv else (0, "", ""),
        )
        HOST_SCRIPT.TUNE_USE_SYSTEMD_RUN = True
        en = self.run_verb("svc.enable", {"unit": "avahi"})
        self.assertTrue(en["ok"])
        self.assertTrue(en["data"]["running"])
        self.assertTrue(
            any("enable" in cmd and "avahi-daemon.socket" in cmd for cmd in self.runner.commands("systemd-run"))
        )

        # 4) non-root 拒绝写操作；Peer 拒绝 svc.disable / svc.enable，放行 svc.slim-list
        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            non_root = self.run_verb("svc.disable", {"unit": "ModemManager.service"})
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertFalse(non_root["ok"])
        self.assertEqual(non_root["error"]["code"], "E_NO_PRIV")

        adapter = HostOps()
        self.assertNotIn("svc.disable", PEER_SAFE_WRITE_VERBS)
        self.assertNotIn("svc.enable", PEER_SAFE_WRITE_VERBS)
        self.assertTrue(adapter.is_write("call", {"params": {"verb": "svc.disable"}}, {"write": True}))
        self.assertTrue(adapter.is_write("call", {"params": {"verb": "svc.enable"}}, {"write": True}))
        self.assertFalse(adapter.is_write("call", {"params": {"verb": "svc.slim-list"}}, {"write": True}))

        with tempfile.TemporaryDirectory() as tmp_ctx:
            paths = make_paths(tmp_ctx)
            ctx = Ctx(paths, command_runner=FakeRunner())
            peer_cfg = {
                "hubWgIp": "10.8.0.1",
                "hubId": "hub-1",
                "peers": {"p1": {"enabled": True, "host": "10.8.0.2", "port": 22, "user": "khcops", "hostKey": PUB_A}},
            }
            peer_deny = adapter.action_call(
                ctx, {"params": {"target": "p1", "verb": "svc.disable", "params": {"unit": "avahi"}}, "config": peer_cfg}
            )
            self.assertFalse(peer_deny["ok"])
            self.assertEqual(peer_deny["error"]["code"], "E_PEER_FORBIDDEN")

    def test_read_chunked_avoids_proc_sys_4mb_enomem(self) -> None:
        """Linux /proc/sys/* 对 4 MiB 单次 read() 会报 ENOMEM，必须按 <=64 KiB 分块读取。"""

        class _ProcSysHandle:
            def __init__(self, data: str | bytes) -> None:
                self._data = data
                self._pos = 0

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, size: int = -1):
                if size < 0 or size > 65536:
                    raise OSError(errno.ENOMEM, "Cannot allocate memory")
                chunk = self._data[self._pos : self._pos + size]
                self._pos += len(chunk)
                return chunk

        files = {
            os.path.join(self.proc_root, "sys", "vm", "swappiness"): "10\n",
            os.path.join(self.proc_root, "sys", "net", "ipv4", "tcp_available_congestion_control"): "reno cubic bbr\n",
            os.path.join(self.proc_root, "sys", "net", "ipv4", "tcp_congestion_control"): "bbr\n",
            os.path.join(self.proc_root, "sys", "net", "core", "default_qdisc"): "fq\n",
        }
        orig_open = open

        def fake_open(path, mode="r", *args, **kwargs):
            if path in files:
                val = files[path]
                return _ProcSysHandle(val.encode("utf-8") if "b" in mode else val)
            return orig_open(path, mode, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=fake_open):
            self.assertEqual(HOST_SCRIPT._read_swappiness(), 10)
            bbr = HOST_SCRIPT._collect_bbr_status()
            self.assertTrue(bbr["supported"])
            self.assertTrue(bbr["enabled"])
            self.assertEqual(HOST_SCRIPT._read_bytes(os.path.join(self.proc_root, "sys", "vm", "swappiness")), b"10\n")

    def test_tune_journal_vacuum_days_rotates_and_validates(self) -> None:
        self._seed_tune_proc()
        dropin = os.path.join(self.etc_root, "systemd", "journald.conf.d", "99-khc.conf")
        _write(dropin, "[Journal]\nSystemMaxUse=100M\n")
        sizes = iter(["90.3M", "28.0M"])
        self.runner.on("journalctl", lambda argv, _: (0, f"take up {next(sizes, '28.0M')}\n", ""))
        jres = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 100, "vacuumDays": 2})
        self.assertTrue(jres["ok"])
        self.assertEqual(jres["data"]["vacuumDays"], 2)
        self.assertEqual(jres["data"]["afterBytes"], 28 * 1024 ** 2)
        self.assertEqual([c for c in self.runner.commands("systemctl") if "restart" in c], [])
        self.assertIn(["journalctl", "--rotate"], self.runner.commands("journalctl"))
        self.assertIn(["journalctl", "--vacuum-time=2d"], self.runner.commands("journalctl"))
        self.assertIn(["journalctl", "--vacuum-size=100M"], self.runner.commands("journalctl"))

        for bad in (1, 31, "2", True):
            err = self.run_verb("tune.journal-vacuum", {"maxSizeMb": 100, "vacuumDays": bad})
            self.assertFalse(err["ok"])
            self.assertEqual(err["error"]["code"], "E_BAD_REQUEST")

    def test_tune_swap_remove_small_ram_headroom_and_zero_used(self) -> None:
        # 512 MiB 小内存机：used=0 时直接允许关闭；used=4 MiB 且 MemAvailable=112 MiB (>= 4 + ~82 MiB) 允许关闭；
        # used=50 MiB 且 MemAvailable=112 MiB (< 50 + ~82 MiB) 仍返回 E_CONFLICT。
        meminfo = os.path.join(self.proc_root, "meminfo")
        fstab = os.path.join(self.etc_root, "fstab")

        def setup_vm(used_kb: int, avail_kb: int) -> None:
            swap_row = f"{HOST_SCRIPT.SWAPFILE_PATH} file 2097148 {used_kb} -2\n"
            self._seed_tune_proc(
                swap_total_kb=2 * 1024 * 1024,
                swap_free_kb=2 * 1024 * 1024 - used_kb,
                swaps_rows=[swap_row],
            )
            txt = (
                read_text(meminfo)
                .replace("MemTotal:       1048576 kB", "MemTotal:        421888 kB")
                .replace("MemAvailable:    600000 kB", f"MemAvailable:    {avail_kb} kB")
            )
            _write(meminfo, txt)
            _write(
                fstab,
                f"UUID=abc / ext4 defaults 0 1\n{HOST_SCRIPT.SWAPFILE_PATH} none swap sw 0 0 # khc-managed-swap\n",
            )

        setup_vm(used_kb=50 * 1024, avail_kb=112 * 1024)
        deny = self.run_verb("tune.swap", {"action": "remove"})
        self.assertFalse(deny["ok"])
        self.assertEqual(deny["error"]["code"], "E_CONFLICT")

        setup_vm(used_kb=4 * 1024, avail_kb=112 * 1024)
        self.runner.on(
            "swapoff",
            lambda argv, _: (self._seed_tune_proc(swap_total_kb=0, swap_free_kb=0, swaps_rows=[]), (0, "", ""))[1],
        )
        ok_small = self.run_verb("tune.swap", {"action": "remove"})
        self.assertTrue(ok_small["ok"])

        setup_vm(used_kb=0, avail_kb=50 * 1024)
        ok_zero = self.run_verb("tune.swap", {"action": "remove"})
        self.assertTrue(ok_zero["ok"])


class PeerSelfUpgradeTests(ScriptTestBase):
    """Peer khc-host self.upgrade 七重护栏与 Hub 适配器联调单测。"""

    def setUp(self) -> None:
        super().setUp()
        from khc import release_verify

        self._rv = release_verify
        self._seed = b"\x2a" * 32
        h = hashlib.sha512(self._seed).digest()
        a = (int.from_bytes(h[:32], "little") & ((1 << 254) - 8)) | (1 << 254)
        pub = release_verify._compress(release_verify._mul(a, release_verify._B))
        self._pubkey_b64 = base64.b64encode(pub).decode("ascii")
        self._bin_dir = os.path.join(self.tmp, "sbin")
        os.makedirs(self._bin_dir, exist_ok=True)
        self._target_path = os.path.join(self._bin_dir, "khc-host")
        HOST_SCRIPT.UPGRADE_PUBKEY_B64 = self._pubkey_b64
        HOST_SCRIPT.UPGRADE_TARGET_PATH = self._target_path

    def _sign_payload(self, version: str, script_bytes: bytes, *, extra_payload: dict | None = None) -> dict:
        sha = hashlib.sha256(script_bytes).hexdigest()
        payload = {"kind": "khc-host-script-v1", "sha256": sha, "version": version}
        if extra_payload:
            payload.update(extra_payload)
        canonical = self._rv.canonical_json(payload).encode("utf-8")
        sig = base64.b64encode(self._rv._ed25519_sign(self._seed, canonical)).decode("ascii")
        return {"payload": payload, "signature": sig}

    def _build_candidate_bytes(self, target_version: str, *, extra_tail: str = "") -> bytes:
        base = HostOps().build_script()
        patched = base.replace(f'SCRIPT_VERSION = "{HOST_SCRIPT.SCRIPT_VERSION}"', f'SCRIPT_VERSION = "{target_version}"', 1)
        if extra_tail:
            patched = patched + "\n" + extra_tail
        return patched.encode("utf-8")

    def _upgrade_params(self, version: str, script_bytes: bytes, *, extra_payload: dict | None = None) -> dict:
        env = self._sign_payload(version, script_bytes, extra_payload=extra_payload)
        gz = gzip.compress(script_bytes, 9, mtime=0)
        return {"signatureEnvelope": env, "scriptGzB64": base64.b64encode(gz).decode("ascii")}

    def test_pubkey_and_canonical_match_release_verify(self) -> None:
        self.assertEqual(HOST_SCRIPT.RELEASE_PUBKEY_B64, self._rv.RELEASE_PUBKEY_B64)
        sample = {"version": "1.10.0", "sha256": "a" * 64, "kind": "khc-host-script-v1"}
        self.assertEqual(HOST_SCRIPT._canonical_sig_json(sample), self._rv.canonical_json(sample))
        self.assertIn("self.upgrade", PEER_SAFE_WRITE_VERBS)
        self.assertIn("self.upgrade", HOST_SCRIPT.PEER_ALLOWED_VERBS)

    def test_self_upgrade_succeeds_creates_bak_and_updates_config(self) -> None:
        old_bytes = b"#!/usr/bin/env python3\n# old 1.10.0\n"
        with open(self._target_path, "wb") as handle:
            handle.write(old_bytes)
        os.chmod(self._target_path, 0o755)
        cfg_path = os.path.join(self.state_dir, "config.json")
        _write(cfg_path, json.dumps({"hubWgIp": "10.8.0.1", "scriptVersion": "1.10.0"}), mode=0o600)

        new_bytes = self._build_candidate_bytes("1.99.0")
        params = self._upgrade_params("1.99.0", new_bytes)
        res = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(params))
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["v"], "1.99.0")
        self.assertFalse(res["data"]["alreadyLatest"])
        self.assertEqual(res["data"]["fromVersion"], HOST_SCRIPT.SCRIPT_VERSION)
        self.assertEqual(res["data"]["toVersion"], "1.99.0")
        bak_path = self._target_path + ".bak"
        self.assertEqual(res["data"]["backupPath"], bak_path)
        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), new_bytes)
        with open(bak_path, "rb") as handle:
            self.assertEqual(handle.read(), old_bytes)
        self.assertEqual(file_mode(self._target_path), 0o755)
        self.assertEqual(file_mode(bak_path), 0o755)
        cfg = json.loads(read_text(cfg_path))
        self.assertEqual(cfg["scriptVersion"], "1.99.0")

    def test_self_upgrade_same_version_is_idempotent(self) -> None:
        old_bytes = b"keep-exact-file"
        with open(self._target_path, "wb") as handle:
            handle.write(old_bytes)
        same_bytes = HostOps().build_script().encode("utf-8")
        params = self._upgrade_params(HOST_SCRIPT.SCRIPT_VERSION, same_bytes)
        res = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(params))
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["data"]["alreadyLatest"])
        self.assertIsNone(res["data"]["backupPath"])
        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), old_bytes)

    def test_self_upgrade_blocks_downgrade_bad_sig_tampered_bytes_and_stdin_limits(self) -> None:
        with open(self._target_path, "wb") as handle:
            handle.write(b"orig")
        cand = self._build_candidate_bytes("1.99.0")

        # 1) 降级拒绝
        downgrade = self._upgrade_params("1.9.0", self._build_candidate_bytes("1.9.0"))
        r_down = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(downgrade))
        self.assertFalse(r_down["ok"])
        self.assertEqual(r_down["error"]["code"], "E_DOWNGRADE_FORBIDDEN")

        # 2) 坏签名与篡改字节拒绝
        bad_sig = self._upgrade_params("1.99.0", cand)
        bad_sig["signatureEnvelope"]["signature"] = base64.b64encode(b"\x00" * 64).decode("ascii")
        r_sig = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(bad_sig))
        self.assertEqual(r_sig["error"]["code"], "E_SIGNATURE_INVALID")

        tampered = self._upgrade_params("1.99.0", cand)
        tampered["scriptGzB64"] = base64.b64encode(gzip.compress(cand + b"#evil", 9, mtime=0)).decode("ascii")
        r_tamper = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(tampered))
        self.assertEqual(r_tamper["error"]["code"], "E_SIGNATURE_INVALID")

        # 3) extra 字段拒绝
        extra_field = self._upgrade_params("1.99.0", cand, extra_payload={"evil": 1})
        r_extra = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(extra_field))
        self.assertEqual(r_extra["error"]["code"], "E_SIGNATURE_INVALID")

        # 4) 普通动词仍严格 64 KiB 上限；仅 self.upgrade 放宽到 512 KiB
        big_json = json.dumps({"note": "x" * (HOST_SCRIPT.MAX_INPUT_BYTES + 100)})
        r_other = HOST_SCRIPT.main(["--peer", "version"], big_json)
        self.assertEqual(r_other["error"]["code"], "E_BAD_REQUEST")

        # 5) 仅限 --peer 模式与 root 权限
        r_non_peer = HOST_SCRIPT.main(["self.upgrade"], json.dumps(self._upgrade_params("1.99.0", cand)))
        self.assertEqual(r_non_peer["error"]["code"], "E_BAD_REQUEST")

        HOST_SCRIPT.ROOT_OVERRIDE = False
        try:
            r_no_root = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(self._upgrade_params("1.99.0", cand)))
        finally:
            HOST_SCRIPT.ROOT_OVERRIDE = True
        self.assertEqual(r_no_root["error"]["code"], "E_NO_PRIV")

        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), b"orig")

    def test_self_upgrade_blocks_gzip_bomb_symlink_and_low_disk(self) -> None:
        with open(self._target_path, "wb") as handle:
            handle.write(b"orig")

        # 1) 流式解压超过 MAX_SCRIPT_RAW_BYTES (2 MiB) 立即拒绝
        huge = b"#" * (HOST_SCRIPT.MAX_SCRIPT_RAW_BYTES + 4096)
        r_bomb = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(self._upgrade_params("1.99.0", huge)))
        self.assertFalse(r_bomb["ok"])
        self.assertEqual(r_bomb["error"]["code"], "E_BAD_REQUEST")

        cand = self._build_candidate_bytes("1.99.0")
        params = self._upgrade_params("1.99.0", cand)

        # 2) 磁盘不足 (< 10 MiB)
        HOST_SCRIPT.DISK_FREE_OVERRIDE = 1024 * 1024
        r_disk = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(params))
        self.assertEqual(r_disk["error"]["code"], "E_DISK_FULL")
        HOST_SCRIPT.DISK_FREE_OVERRIDE = 20 * 1024**3

        # 3) 目标或 .bak 是符号链接时拒绝（绝不写穿到外部路径）
        outside = os.path.join(self.tmp, "outside.txt")
        _write(outside, "untouched")
        os.unlink(self._target_path)
        os.symlink(outside, self._target_path)
        r_sym = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(params))
        self.assertEqual(r_sym["error"]["code"], "E_PROTECTED")
        self.assertEqual(read_text(outside), "untouched")

    def test_self_upgrade_pre_check_failure_keeps_target_and_post_check_failure_rolls_back(self) -> None:
        orig_bytes = b"#!/usr/bin/env python3\n# original working\n"
        with open(self._target_path, "wb") as handle:
            handle.write(orig_bytes)
        os.chmod(self._target_path, 0o755)

        # 1) 语法错误：py_compile 在替换前拦截，现网文件零改动且无临时残留
        broken = b"def broken(:\n"
        r_syntax = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(self._upgrade_params("1.99.0", broken)))
        self.assertEqual(r_syntax["error"]["code"], "E_SELF_TEST_FAILED")
        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), orig_bytes)
        self.assertEqual(os.listdir(self._bin_dir), ["khc-host"])

        # 2) 自检返回错版本号：替换前拦截
        wrong_ver = self._build_candidate_bytes("1.98.0").replace(b'SCRIPT_VERSION = "1.98.0"', b'SCRIPT_VERSION = "1.11.0"', 1)
        params_bad_ver = self._upgrade_params("1.99.0", wrong_ver)
        r_bad_ver = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(params_bad_ver))
        self.assertEqual(r_bad_ver["error"]["code"], "E_SELF_TEST_FAILED")
        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), orig_bytes)

        # 3) 替换前自检通过，但替换后对 target_path 的复验失败：必须自动用 .bak 原子回滚
        cand = self._build_candidate_bytes("1.99.0")

        def fail_only_on_target(argv, input_text, timeout):
            if len(argv) >= 3 and argv[1] == self._target_path and argv[2] == "--peer":
                return 1, "", "post-replace crashed"
            proc = subprocess.run(argv, input=input_text, capture_output=True, text=True, timeout=timeout, check=False)
            return proc.returncode, proc.stdout or "", proc.stderr or ""

        HOST_SCRIPT.UPGRADE_SELF_TEST_RUNNER = fail_only_on_target
        r_rollback = HOST_SCRIPT.main(["--peer", "self.upgrade"], json.dumps(self._upgrade_params("1.99.0", cand)))
        self.assertEqual(r_rollback["error"]["code"], "E_UPGRADE_ROLLED_BACK")
        with open(self._target_path, "rb") as handle:
            self.assertEqual(handle.read(), orig_bytes)

    def test_hub_adapter_dispatches_and_interprets_self_upgrade(self) -> None:
        adapter = HostOps()
        paths = make_paths(self.tmp)
        runner = FakeRunner()
        ctx = Ctx(paths, command_runner=runner)
        os.makedirs(adapter.data_dir(ctx), exist_ok=True)
        atomic_write(adapter.known_hosts_path(ctx), f"10.8.0.2 {PUB_A}\n", mode=0o600)
        cfg = {
            "hubWgIp": "10.8.0.1",
            "hubId": "hub-1",
            "peers": {"p1": {"enabled": True, "host": "10.8.0.2", "port": 22, "user": "khcops", "hostKey": PUB_A}},
        }
        hub_bytes = adapter.build_script().encode("utf-8")
        sig_env = self._sign_payload(HOST_SCRIPT.SCRIPT_VERSION, hub_bytes)

        # 1) Hub 拦截坏签名与 target=self，绝不发起 SSH
        r_self = adapter.action_call(ctx, {"params": {"target": "self", "verb": "self.upgrade", "params": {"signatureEnvelope": sig_env}}, "config": cfg})
        self.assertEqual(r_self["error"]["code"], "E_BAD_REQUEST")

        wrong_env = self._sign_payload("1.99.0", hub_bytes)
        r_mismatch = adapter.action_call(ctx, {"params": {"target": "p1", "verb": "self.upgrade", "params": {"signatureEnvelope": wrong_env}}, "config": cfg})
        self.assertEqual(r_mismatch["error"]["code"], "E_SIGNATURE_INVALID")
        self.assertEqual(runner.calls, [])

        # 2) Hub 验证通过 -> 携带 scriptGzB64 走 WG SSH，正常返回且 audit 只记元信息
        seen_inputs: list[str] = []

        def fake_ssh(argv, **kwargs):
            seen_inputs.append(kwargs.get("input") or "")
            return RunResult(
                argv,
                0,
                json.dumps({
                    "ok": True,
                    "v": HOST_SCRIPT.SCRIPT_VERSION,
                    "data": {"fromVersion": "1.10.0", "toVersion": HOST_SCRIPT.SCRIPT_VERSION, "alreadyLatest": False},
                }),
                "",
            )

        ctx_ok = Ctx(paths, command_runner=fake_ssh)
        ok_res = adapter.action_call(
            ctx_ok,
            {"params": {"target": "p1", "verb": "self.upgrade", "params": {"signatureEnvelope": sig_env}}, "config": cfg},
        )
        self.assertTrue(ok_res["ok"], ok_res)
        self.assertEqual(ok_res["audit"]["verb"], "self.upgrade")
        self.assertTrue(ok_res["audit"]["write"])
        sent = json.loads(seen_inputs[0])
        self.assertIn("scriptGzB64", sent)
        self.assertNotIn("scriptGzB64", json.dumps(ok_res["audit"]))

        # 3) 旧 Peer (< 1.10.0) 返回 E_UNKNOWN_VERB 或 64K 参数超限 E_BAD_REQUEST -> 统一映射 E_UPGRADE_UNSUPPORTED
        ctx_old = Ctx(
            paths,
            command_runner=lambda argv, **_: RunResult(
                argv, 0, json.dumps({"ok": False, "v": "1.9.0", "error": {"code": "E_UNKNOWN_VERB", "message": "未知动词"}}), ""
            ),
        )
        old_res = adapter.action_call(
            ctx_old,
            {"params": {"target": "p1", "verb": "self.upgrade", "params": {"signatureEnvelope": sig_env}}, "config": cfg},
        )
        self.assertEqual(old_res["error"]["code"], "E_UPGRADE_UNSUPPORTED")

        # 4) 支持 self.upgrade 的 Peer (1.10.0) 遇到真实错误 (如 E_DISK_FULL) 不得被 E_SCRIPT_OLD 吞掉
        ctx_disk = Ctx(
            paths,
            command_runner=lambda argv, **_: RunResult(
                argv, 0, json.dumps({"ok": False, "v": "1.10.0", "error": {"code": "E_DISK_FULL", "message": "磁盘不足"}}), ""
            ),
        )
        disk_res = adapter.action_call(
            ctx_disk,
            {"params": {"target": "p1", "verb": "self.upgrade", "params": {"signatureEnvelope": sig_env}}, "config": cfg},
        )
        self.assertEqual(disk_res["error"]["code"], "E_DISK_FULL")


class KernelFirewallAutoSyncTests(unittest.TestCase):
    def test_kernel_apply_and_task_actions_sync_host_ops_only_in_confirmed_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paths = make_paths(tmp)
            sync_invocations: list[list[str]] = []
            runner = FakeRunner()

            def spy_runner(argv, **kwargs):
                if any("__fw_sync_apps" in str(part) for part in argv):
                    sync_invocations.append([str(p) for p in argv])
                    return RunResult(
                        [str(p) for p in argv],
                        0,
                        json.dumps({"ok": True, "v": HOST_SCRIPT.SCRIPT_VERSION, "data": {"synced": True}}),
                        "",
                    )
                return runner(argv, **kwargs)

            kernel = make_kernel(paths, runner=spy_runner)
            host_ops = kernel.get_adapter("host-ops")
            catalog = kernel.get_adapter("app-catalog")
            fw_dir = host_ops.self_state_dir(Ctx(paths))
            os.makedirs(fw_dir, exist_ok=True)
            fw_state_file = os.path.join(fw_dir, "fw.state.json")

            # 1) open 模式（无 fw.state.json）下 apply caddy-site 不触发 __fw_sync_apps
            res_open = kernel.handle_action(
                "caddy-site",
                "apply",
                {
                    "expectRev": 1,
                    "idempotencyKey": "k-open-1",
                    "config": {
                        "sites": [
                            {
                                "name": "s1",
                                "domains": ["a.example.com"],
                                "listenPort": 8443,
                                "upstreams": ["127.0.0.1:8080"],
                            }
                        ]
                    },
                },
            )
            self.assertTrue(res_open["ok"], res_open)
            self.assertEqual(sync_invocations, [])

            # 2) 已确认 allowlist -> apply 自动触发 __fw_sync_apps
            _write(fw_state_file, json.dumps({"rev": "r1", "mode": "allowlist", "pending": None}), mode=0o600)
            res_allow = kernel.handle_action(
                "caddy-site",
                "apply",
                {
                    "expectRev": 2,
                    "idempotencyKey": "k-allow-2",
                    "config": {
                        "sites": [
                            {
                                "name": "s1",
                                "domains": ["a.example.com"],
                                "listenPort": 9443,
                                "upstreams": ["127.0.0.1:8080"],
                            }
                        ]
                    },
                },
            )
            self.assertTrue(res_allow["ok"], res_allow)
            self.assertEqual(len(sync_invocations), 1)
            self.assertIn("__fw_sync_apps", sync_invocations[0])

            # 3) pending!=None（60s 防锁死确认等待期）-> 跳过自动同步
            _write(fw_state_file, json.dumps({"rev": "r1", "mode": "allowlist", "pending": {"token": "abc"}}), mode=0o600)
            res_pending = kernel.handle_action(
                "caddy-site",
                "apply",
                {
                    "expectRev": 3,
                    "idempotencyKey": "k-pending-3",
                    "config": {
                        "sites": [
                            {
                                "name": "s1",
                                "domains": ["a.example.com"],
                                "listenPort": 7443,
                                "upstreams": ["127.0.0.1:8080"],
                            }
                        ]
                    },
                },
            )
            self.assertTrue(res_pending["ok"], res_pending)
            self.assertEqual(len(sync_invocations), 1)

            # 4) 恢复 pending=None，task 类动作（manifest_install）写入清单记录后触发 __fw_sync_apps
            _write(fw_state_file, json.dumps({"rev": "r1", "mode": "allowlist", "pending": None}), mode=0o600)

            def fake_manifest_install(_ctx, _body):
                rec_path = os.path.join(paths.data_dir, "app-manifests", "sing-box.json")
                _write(rec_path, json.dumps({"manifestId": "sing-box", "endpoints": []}), mode=0o600)
                return {"cards": []}

            with mock.patch.object(catalog, "action_manifest_install", side_effect=fake_manifest_install):
                task_res = kernel.handle_action(
                    "app-catalog",
                    "manifest_install",
                    {"idempotencyKey": "k-task-1", "params": {"manifestId": "sing-box"}},
                )
                done = wait_task(kernel, task_res["taskId"])
                self.assertEqual(done["state"], "done")
            self.assertEqual(len(sync_invocations), 2)


class NetListenVerbTests(unittest.TestCase):
    """net.listen 只读采集：双栈合并、socket activation 非 PID 1 优先、WG 端口归属与系统噪音过滤。"""

    def test_collect_listening_merges_dual_stack_and_filters_noise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = os.path.join(tmp, "proc")
            etc_root = os.path.join(tmp, "etc")
            os.makedirs(os.path.join(proc_root, "net"), exist_ok=True)
            os.makedirs(os.path.join(proc_root, "sys", "net", "ipv4"), exist_ok=True)
            os.makedirs(os.path.join(etc_root, "wireguard"), exist_ok=True)
            _write(os.path.join(proc_root, "sys", "net", "ipv4", "ip_local_port_range"), "32768 60999\n")
            _write(
                os.path.join(etc_root, "wireguard", "khc0.conf"),
                "[Interface]\nListenPort = 3000\n",
            )

            # TCP4: 0.0.0.0:9120 (hermes, inode 1001), 0.0.0.0:22 (sshd+systemd, inode 1002), 127.0.0.53:53 (systemd-resolve, inode 1003)
            _write(
                os.path.join(proc_root, "net", "tcp"),
                "\n".join(
                    [
                        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
                        "   0: 00000000:23A0 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1001",
                        "   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1002",
                        "   2: 3500007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000   100        0 1003",
                    ]
                )
                + "\n",
            )
            # TCP6: [::]:22 (sshd, inode 1004)
            _write(
                os.path.join(proc_root, "net", "tcp6"),
                "\n".join(
                    [
                        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
                        "   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 1004",
                    ]
                )
                + "\n",
            )
            # UDP4: 0.0.0.0:3000 (WG kernel, inode 2001), 0.0.0.0:54355 (cloudflared ephemeral, inode 2002)
            _write(
                os.path.join(proc_root, "net", "udp"),
                "\n".join(
                    [
                        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
                        "   0: 00000000:0BB8 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 2001",
                        "   1: 00000000:D453 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 2002",
                    ]
                )
                + "\n",
            )
            _write(os.path.join(proc_root, "net", "udp6"), "  sl  local_address\n")

            def add_proc(pid: int, comm: str, cmdline: str, inodes: list[str]) -> None:
                pdir = os.path.join(proc_root, str(pid))
                os.makedirs(os.path.join(pdir, "fd"), exist_ok=True)
                _write(os.path.join(pdir, "comm"), comm + "\n")
                with open(os.path.join(pdir, "cmdline"), "wb") as handle:
                    handle.write(cmdline.encode("utf-8").replace(b" ", b"\x00"))
                _write(os.path.join(pdir, "status"), "Uid:\t0\t0\t0\t0\n")
                for idx, inode in enumerate(inodes):
                    os.symlink(f"socket:[{inode}]", os.path.join(pdir, "fd", str(idx + 3)))

            add_proc(1, "systemd", "/sbin/init", ["1002"])
            add_proc(3522, "sshd", "sshd: /usr/sbin/sshd -D", ["1002", "1004"])
            add_proc(562783, "hermes", "python3 -m hermes --port 9120", ["1001"])
            add_proc(456, "systemd-resolve", "/lib/systemd/systemd-resolved", ["1003"])
            add_proc(237070, "cloudflared", "/usr/bin/cloudflared tunnel run", ["2002"])

            with mock.patch.object(HOST_SCRIPT, "PROC_ROOT", proc_root), mock.patch.object(
                HOST_SCRIPT, "ETC_ROOT", etc_root
            ):
                res = HOST_SCRIPT.net_listen_verb({}, [])
            self.assertTrue(res["ok"])
            data = res["data"]
            items = data["items"]
            by_key = {(item["proto"], item["port"]): item for item in items}

            # sshd IPv4+IPv6 合并为一条，且优先显示 sshd 而非 PID 1 systemd
            self.assertEqual(by_key[("tcp", 22)]["process"], "sshd")
            self.assertEqual(by_key[("tcp", 22)]["address"], "*")
            self.assertEqual(by_key[("tcp", 22)]["scope"], "all")
            self.assertFalse(by_key[("tcp", 22)]["systemNoise"])

            # hermes 9120 标记为非噪音业务端口
            self.assertEqual(by_key[("tcp", 9120)]["process"], "hermes")
            self.assertEqual(by_key[("tcp", 9120)]["pid"], 562783)
            self.assertFalse(by_key[("tcp", 9120)]["systemNoise"])

            # WireGuard 内核 UDP 3000 归属到 wireguard (khc0) 且不被过滤
            self.assertEqual(by_key[("udp", 3000)]["process"], "wireguard (khc0)")
            self.assertFalse(by_key[("udp", 3000)]["systemNoise"])

            # systemd-resolve 与 cloudflared UDP 高位临时口被标记为系统噪音
            self.assertTrue(by_key[("tcp", 53)]["systemNoise"])
            self.assertTrue(by_key[("udp", 54355)]["systemNoise"])
            self.assertEqual(data["businessCount"], 3)
            self.assertEqual(data["hiddenNoiseCount"], 2)
            self.assertIn("net.listen", HOST_SCRIPT.PEER_ALLOWED_VERBS)
