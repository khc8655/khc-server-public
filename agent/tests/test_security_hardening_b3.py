"""Batch B3 安全加固回归测试：内置应用清单离线 Ed25519 验签与 /run/khc-agent/exec 执行隔离。"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import tempfile
import unittest
from unittest import mock

from khc import app_manifests as mod, release_verify
from khc.adapters import Ctx, RunResult
from khc.app_manifests import ManifestError, run_manifest, validate_manifest
from khc.util import BadRequest

from .support import TEST_RELEASE_PUBKEY_B64, make_paths, sign_app_manifest
from .test_app_manifests import APP_USER, CREDS, INSTALL, UNINSTALL, account, manifest, sha

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class RecordingRunner:
    def __init__(self, *, rc: int = 0, stdout: str = "KHC_RESULT={}\n", stderr: str = "") -> None:
        self.rc = rc
        self.stdout = stdout
        self.stderr = stderr
        self.calls: list[list[str]] = []
        self.seen_script_paths: list[str] = []
        self.seen_cwds: list[str | None] = []
        self.seen_dir_modes: list[int] = []

    def __call__(self, cmd, *, timeout=None, input=None, env=None, cwd=None):
        argv = [str(part) for part in cmd]
        self.calls.append(argv)
        self.seen_cwds.append(cwd)
        script_path = argv[-1]
        if script_path.endswith(".sh"):
            self.seen_script_paths.append(script_path)
            self.seen_dir_modes.append(os.stat(os.path.dirname(script_path)).st_mode & 0o777)
        return RunResult(cmd=argv, rc=self.rc, stdout=self.stdout, stderr=self.stderr)


class AppManifestSignatureAndIsolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="khc-b3-sec-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.paths = make_paths(self.tmp)
        self.chown_mock = mock.patch.object(mod, "_chown_to_user")
        patches = [
            self.chown_mock,
            mock.patch.object(mod, "APP_ROOT", os.path.join(self.tmp, "khc-apps")),
            mock.patch.object(mod.pwd, "getpwnam", side_effect=lambda n: account(n)),
            mock.patch.object(mod.grp, "getgrall", return_value=[]),
            mock.patch.object(mod, "_user_bus_exists", return_value=True),
            mock.patch.object(release_verify, "RELEASE_PUBKEY_B64", TEST_RELEASE_PUBKEY_B64),
        ]
        self.chown = patches[0].start()
        for patcher in patches[1:]:
            patcher.start()
        for patcher in patches:
            self.addCleanup(patcher.stop)

    def _ctx(self, runner: RecordingRunner) -> Ctx:
        return Ctx(self.paths, command_runner=runner, log=lambda _: None)

    def test_missing_signature_rejected_before_any_execution(self) -> None:
        runner = RecordingRunner()
        with self.assertRaises(BadRequest) as caught:
            run_manifest(
                self._ctx(runner),
                manifest=manifest(),
                manifest_id="test-app",
                action="install",
                manifest_signature=None,
                **CREDS,
            )
        self.assertEqual(caught.exception.code, "manifest_signature_missing")
        self.assertEqual(runner.seen_script_paths, [])
        self.assertFalse(any(c[0] in ("runuser", "systemd-run") for c in runner.calls))
        self.chown.assert_not_called()

    def test_tampered_script_rejected_even_if_sha256_updated(self) -> None:
        spec = manifest()
        sig = sign_app_manifest("test-app", spec)
        evil = copy.deepcopy(spec)
        evil_script = INSTALL + "id > /tmp/pwn\n"
        evil["scripts"]["install"] = evil_script
        evil["sha256"]["install"] = sha(evil_script)

        runner = RecordingRunner()
        with self.assertRaises(BadRequest) as caught:
            run_manifest(
                self._ctx(runner),
                manifest=evil,
                manifest_id="test-app",
                action="install",
                manifest_signature=sig,
                **CREDS,
            )
        self.assertEqual(caught.exception.code, "manifest_signature_mismatch")
        self.assertEqual(runner.seen_script_paths, [])
        self.assertFalse(any(c[0] in ("runuser", "systemd-run") for c in runner.calls))
        self.chown.assert_not_called()

    def test_tampered_runtime_mode_and_writes_rejected(self) -> None:
        spec = manifest(runtime={"mode": "create", "user": APP_USER, "linger": True})
        sig = sign_app_manifest("test-app", spec)

        tampered_mode = copy.deepcopy(spec)
        tampered_mode["runtime"]["mode"] = "root"
        with self.assertRaises(BadRequest) as caught_mode:
            run_manifest(
                self._ctx(RecordingRunner()),
                manifest=tampered_mode,
                manifest_id="test-app",
                action="install",
                runtime_mode="root",
                manifest_signature=sig,
            )
        self.assertEqual(caught_mode.exception.code, "manifest_signature_mismatch")

        tampered_writes = copy.deepcopy(spec)
        tampered_writes["writes"] = ["~/other"]
        with self.assertRaises(BadRequest) as caught_writes:
            run_manifest(
                self._ctx(RecordingRunner()),
                manifest=tampered_writes,
                manifest_id="test-app",
                action="install",
                manifest_signature=sig,
                **CREDS,
            )
        self.assertEqual(caught_writes.exception.code, "manifest_signature_mismatch")

        tampered_sig = copy.deepcopy(sig)
        tampered_sig["signature"] = "A" * 86 + "=="
        with self.assertRaises(BadRequest) as caught_sig:
            run_manifest(
                self._ctx(RecordingRunner()),
                manifest=spec,
                manifest_id="test-app",
                action="install",
                manifest_signature=tampered_sig,
                **CREDS,
            )
        self.assertEqual(caught_sig.exception.code, "manifest_signature_invalid")

    def test_symlink_app_home_is_rejected_without_chown_or_execution(self) -> None:
        spec = manifest()
        sig = sign_app_manifest("test-app", spec)
        user_data_dir = os.path.join(mod.APP_ROOT, "data", APP_USER)
        os.makedirs(user_data_dir, exist_ok=True)
        outside = os.path.join(self.tmp, "outside-secret")
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write("secret\n")
        os.symlink(outside, os.path.join(user_data_dir, "test-app"))

        runner = RecordingRunner()
        with self.assertRaises(ManifestError):
            run_manifest(
                self._ctx(runner),
                manifest=spec,
                manifest_id="test-app",
                action="install",
                manifest_signature=sig,
                **CREDS,
            )
        self.assertEqual(runner.seen_script_paths, [])
        self.assertFalse(any(c[0] in ("runuser", "systemd-run") for c in runner.calls))
        self.chown.assert_not_called()

    def test_exec_dir_is_isolated_under_run_and_removed_even_on_failure(self) -> None:
        spec = manifest()
        sig = sign_app_manifest("test-app", spec)
        runner = RecordingRunner(rc=2, stderr="failed")
        with self.assertRaises(ManifestError):
            run_manifest(
                self._ctx(runner),
                manifest=spec,
                manifest_id="test-app",
                action="install",
                manifest_signature=sig,
                **CREDS,
            )
        self.assertEqual(len(runner.seen_script_paths), 1)
        script_path = runner.seen_script_paths[0]
        self.assertIn(os.path.join("run", "khc-agent", "exec"), script_path)
        self.assertFalse(os.path.exists(os.path.dirname(script_path)))
        self.assertEqual(runner.seen_dir_modes, [0o755])

    def test_builtin_index_matches_python_canonical_payload_and_pins(self) -> None:
        index_path = os.path.join(REPO_ROOT, "apps", "manifests", "index.json")
        with open(index_path, encoding="utf-8") as handle:
            entries = json.load(handle)
        self.assertGreaterEqual(len(entries), 2)
        for entry in entries:
            m = entry["manifest"]
            self.assertEqual(m.get("schema"), 2)
            self.assertNotEqual(m.get("version"), "latest")
            checked = validate_manifest(m)
            payload = release_verify.build_app_manifest_sign_payload(entry["id"], checked)
            self.assertEqual(payload["kind"], "khc-app-manifest-v1")
            self.assertEqual(
                payload["sha256"]["install"],
                hashlib.sha256(m["scripts"]["install"].encode("utf-8")).hexdigest(),
            )


if __name__ == "__main__":
    unittest.main()
