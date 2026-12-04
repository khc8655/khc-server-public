"""Batch B2 安全加固回归测试（Agent 内核、适配器与安装脚本）。"""

from __future__ import annotations

import importlib.util
import json
import os
import ssl
import tempfile
import unittest

from adapters.caddy_site import normalize_log_path, normalize_root
from adapters.wireguard import (
    WireGuard,
    build_client_conf,
    render_peer_install_script,
)
from khc.adapters import Adapter, Ctx, File, default_downloader
from khc.auth import Auth
from khc.http import DEFAULT_SELF_CHECK_SOURCES, create_server
from khc.kernel import StateStore
from khc.tasks import Task
from khc.upgrade import UpgradeService
from khc.util import AdapterError, DownloadFailed, ValidationFailed

from .support import (
    ADAPTERS_DIR,
    FakeRunner,
    HttpHarness,
    TEST_TOKEN,
    join_kernel_tasks,
    make_kernel,
    make_paths,
    signed_headers,
)


def _load_module(name: str, path: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


KHC_HOST = _load_module("khc_b2_test_host_script", os.path.join(ADAPTERS_DIR, "host_ops", "khc_host.py"))
HOST_OPS_MOD = _load_module("khc_b2_test_host_ops", os.path.join(ADAPTERS_DIR, "host_ops.py"))


class _EscapeAdapter(Adapter):
    name = "escape-demo"
    version = "1.0.0"
    api = 1
    schema = {"type": "object", "properties": {"target": {"type": "string"}}}

    def render(self, ctx: Ctx, config):
        return [File(str(config["target"]), "evil\n", mode=0o600)]


class AgentCoreHardeningTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="khc-b2-core-")
        self.addCleanup(self._tmp.cleanup)
        self.addCleanup(join_kernel_tasks)
        self.paths = make_paths(self._tmp.name)

    def test_non_ascii_signature_returns_401_not_500(self) -> None:
        kernel = make_kernel(self.paths, [])
        harness = HttpHarness(kernel, TEST_TOKEN).start()
        self.addCleanup(harness.stop)

        headers = signed_headers(TEST_TOKEN, "GET", "/state")
        # 含非 ASCII 字符的签名（原实现会在 hmac.compare_digest 抛出 TypeError 500）
        headers["X-Khc-Sig"] = "é" * 64
        status, payload, resp_headers = harness.request("GET", "/state", signed=False, headers=headers)
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "unauthorized")
        self.assertEqual(resp_headers.get("connection"), "close")

    def test_health_always_returns_connection_close(self) -> None:
        kernel = make_kernel(self.paths, [])
        harness = HttpHarness(kernel, TEST_TOKEN).start()
        self.addCleanup(harness.stop)

        status, payload, resp_headers = harness.request("GET", "/health", signed=False)
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(resp_headers.get("connection"), "close")

    def test_remote_self_check_cannot_bypass_panel_version_but_loopback_can(self) -> None:
        kernel = make_kernel(self.paths, [])
        remote_harness = HttpHarness(kernel, TEST_TOKEN, self_check_sources=()).start()
        self.addCleanup(remote_harness.stop)
        status, payload, _ = remote_harness.request(
            "GET", "/state", panel_version=None, headers={"X-Khc-Self-Check": "1"}
        )
        self.assertEqual(status, 426)
        self.assertEqual(payload["error"]["code"], "panel_too_old")

        loopback_harness = HttpHarness(kernel, TEST_TOKEN, self_check_sources=DEFAULT_SELF_CHECK_SOURCES).start()
        self.addCleanup(loopback_harness.stop)
        status2, payload2, _ = loopback_harness.request("GET", "/state", panel_version=None)
        self.assertEqual(status2, 200)
        self.assertTrue(payload2["ok"])

    def test_kernel_safe_path_blocks_out_of_allowlist_and_symlink_escape(self) -> None:
        kernel = make_kernel(self.paths, [_EscapeAdapter()], runner=FakeRunner())

        # 1. 越界目录（/etc/cron.d/evil）必须被内核拒绝
        outside = os.path.join(self.paths.root, "etc", "cron.d", "evil")
        with self.assertRaises(AdapterError):
            kernel.handle_action(
                "escape-demo",
                "apply",
                {"config": {"target": outside}, "idempotencyKey": "k-outside"},
            )

        # 2. 白名单目录内的符号链接逃逸必须被拒绝
        app_dir = self.paths.app_config_dir("escape-demo")
        os.makedirs(app_dir, exist_ok=True)
        escape_target = os.path.join(self._tmp.name, "outside-secret.txt")
        symlink_path = os.path.join(app_dir, "linked.conf")
        os.symlink(escape_target, symlink_path)
        with self.assertRaises(AdapterError):
            kernel.handle_action(
                "escape-demo",
                "apply",
                {"config": {"target": symlink_path}, "idempotencyKey": "k-symlink"},
            )
        self.assertFalse(os.path.exists(escape_target))

    def test_state_store_strips_secret_material_on_disk(self) -> None:
        store = StateStore(self.paths)
        store.set_applied(
            "certificates",
            rev=1,
            config={
                "items": [
                    {
                        "name": "example",
                        "certPem": "-----BEGIN CERTIFICATE-----",
                        "keyPem": "SUPER-SECRET-PRIVATE-KEY",
                        "privateKey": "WG-PRIV-KEY",
                        "presharedKey": "WG-PSK",
                    }
                ]
            },
        )
        with open(self.paths.state_file, encoding="utf-8") as handle:
            raw = handle.read()
        self.assertNotIn("SUPER-SECRET-PRIVATE-KEY", raw)
        self.assertNotIn("WG-PRIV-KEY", raw)
        self.assertNotIn("WG-PSK", raw)
        self.assertIn("-----BEGIN CERTIFICATE-----", raw)

    def test_task_record_redacts_secrets_on_disk_but_keeps_live_result(self) -> None:
        task = Task("t-secret", "wireguard", "client_conf")
        task.result = {
            "ok": True,
            "privateKey": "LIVE-PRIV-KEY",
            "keyPem": "LIVE-KEY-PEM",
            "cards": [
                {"kind": "secret", "label": "私钥", "value": "CARD-SECRET"},
                {"kind": "text", "label": "状态", "value": "正常"},
            ],
        }
        # 内存中仍可返回给本次响应
        live = task.to_dict()
        self.assertEqual(live["result"]["privateKey"], "LIVE-PRIV-KEY")
        self.assertEqual(live["result"]["cards"][0]["value"], "CARD-SECRET")
        # 落盘记录必须彻底剥离私钥并脱敏 secret 卡片
        record = task.to_record()
        dumped = json.dumps(record, ensure_ascii=False)
        self.assertNotIn("LIVE-PRIV-KEY", dumped)
        self.assertNotIn("LIVE-KEY-PEM", dumped)
        self.assertNotIn("CARD-SECRET", dumped)
        self.assertIn("正常", dumped)

    def test_default_downloader_rejects_non_https_schemes(self) -> None:
        dest = os.path.join(self._tmp.name, "out.bin")
        ctx = Ctx(self.paths, command_runner=FakeRunner(), downloader=default_downloader)
        for bad_url in ("file:///etc/passwd", "http://example.com/a.tar.gz", "ftp://example.com/a"):
            with self.assertRaises(ValueError, msg=bad_url):
                default_downloader(bad_url, dest, timeout=2.0)
            with self.assertRaises(DownloadFailed, msg=bad_url):
                ctx.download(bad_url, dest, timeout=2.0)

    def test_tls_server_pins_minimum_tls_v1_2(self) -> None:
        cert = os.path.join(self._tmp.name, "cert.pem")
        key = os.path.join(self._tmp.name, "key.pem")
        import shutil
        import subprocess

        if shutil.which("openssl") is None:
            self.skipTest("openssl 不可用")
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-subj",
                "/CN=127.0.0.1",
                "-days",
                "1",
                "-keyout",
                key,
                "-out",
                cert,
            ],
            check=True,
            capture_output=True,
        )
        kernel = make_kernel(self.paths, [])
        server = create_server(
            kernel,
            Auth(TEST_TOKEN),
            host="127.0.0.1",
            port=0,
            tls_cert=cert,
            tls_key=key,
        )
        self.addCleanup(server.server_close)
        self.assertIsNotNone(server.khc_ssl_context)
        self.assertEqual(server.khc_ssl_context.minimum_version, ssl.TLSVersion.TLSv1_2)


class AdapterHardeningTests(unittest.TestCase):
    def test_khc_host_peer_mode_enforces_whitelist_on_peer(self) -> None:
        for forbidden in ("cron.set", "fw.apply", "fw.confirm", "cleanup", "svc.disable", "__fw_rollback"):
            res = KHC_HOST.main(["--peer"], "{}", env={"SSH_ORIGINAL_COMMAND": forbidden})
            self.assertFalse(res["ok"], forbidden)
            self.assertEqual(res["error"]["code"], "E_PEER_FORBIDDEN", forbidden)

        # 只读动词在 --peer 模式下仍放行
        ok_res = KHC_HOST.main(["--peer"], "{}", env={"SSH_ORIGINAL_COMMAND": "version"})
        self.assertTrue(ok_res["ok"], ok_res)

    def test_host_ops_onboard_locks_authorized_keys_and_sudoers_to_peer_flag(self) -> None:
        with tempfile.TemporaryDirectory(prefix="khc-b2-onboard-") as tmp:
            paths = make_paths(tmp)
            adapter = HOST_OPS_MOD.HostOps()
            cmd = adapter._install_command(
                hub_wg_ip="10.8.0.1",
                hub_id="hub-1",
                user="khcops",
                public_key="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData1234567890123456789012345678901234 khc-hub-hub-1",
                script="#!/usr/bin/env python3\nprint('ok')\n",
            )
            self.assertIn('command="sudo -n /usr/local/sbin/khc-host --peer"', cmd)
            self.assertIn("NOPASSWD: /usr/local/sbin/khc-host --peer", cmd)

    def test_wireguard_rejects_custom_post_hooks_and_injections(self) -> None:
        with tempfile.TemporaryDirectory(prefix="khc-b2-wg-") as tmp:
            paths = make_paths(tmp)
            ctx = Ctx(paths, command_runner=FakeRunner())
            wg = WireGuard()
            base_iface = {
                "name": "wg0",
                "address": "10.99.0.1/24",
                "listenPort": 51820,
                "privateKey": "A" * 43 + "=",
                "publicKey": "B" * 43 + "=",
                "publicEndpoint": "203.0.113.10:51820",
            }
            for field in ("postUp", "postDown"):
                cfg = {"interface": {**base_iface, field: "id > /tmp/pwn"}, "peers": []}
                with self.assertRaises(ValidationFailed, msg=field):
                    wg.render(ctx, cfg)

            peer = {
                "name": "alice",
                "privateKey": "C" * 43 + "=",
                "publicKey": "D" * 43 + "=",
                "allowedIps": ["10.99.0.2/32"],
                "egress": "all",
            }
            # allowed_ips heredoc 注入必须被拦截
            with self.assertRaises(ValidationFailed):
                build_client_conf(base_iface, peer, allowed_ips="10.99.0.0/24\nKHC_WG_CONF\nid")

            # egress=all + 域名 endpoint 必须拒绝（防止 ip route replace domain/32 断网）
            dns_iface = {**base_iface, "publicEndpoint": "vpn.example.com:51820"}
            with self.assertRaises(ValidationFailed):
                build_client_conf(dns_iface, peer)

            # render_peer_install_script 拦截 heredoc 分隔符与非法 peer 名
            with self.assertRaises(ValidationFailed):
                render_peer_install_script("alice", "[Interface]\nKHC_WG_CONF\nrm -rf /", "10.99.0.1")
            with self.assertRaises(ValidationFailed):
                render_peer_install_script("alice;id", "[Interface]\n", "10.99.0.1")
            with self.assertRaises(ValidationFailed):
                render_peer_install_script("alice", "[Interface]\n", "10.99.0.1;id")

    def test_caddy_site_restricts_root_and_log_path(self) -> None:
        for bad_root in ("/srv", "/etc/caddy/khc-certs", "/var/lib/caddy", "/etc", "/var/www2"):
            with self.assertRaises(ValidationFailed, msg=bad_root):
                normalize_root(bad_root)
        self.assertEqual(normalize_root("/var/www/site/"), "/var/www/site")

        for bad_log in ("/var/log/syslog", "/etc/caddy/Caddyfile", "/tmp/caddy.log", "/var/log/caddy2/a.log"):
            with self.assertRaises(ValidationFailed, msg=bad_log):
                normalize_log_path(bad_log)
        self.assertEqual(normalize_log_path("/var/log/caddy/site.log"), "/var/log/caddy/site.log")

    def test_watchdog_token_parser_skips_comments_and_uninstall_has_no_pkill_f(self) -> None:
        with tempfile.TemporaryDirectory(prefix="khc-b2-tok-") as tmp:
            paths = make_paths(tmp)
            upgrader = UpgradeService(paths, install_dir=os.path.join(tmp, "opt"), current_version="0.13.0")
            script = upgrader._watchdog_script(os.path.join(tmp, "bak"), "0.14.0")
            start = script.index("def read_first_token(path):")
            end = script.index("\ndef healthy():", start)
            ns: dict[str, object] = {}
            exec(script[start:end], ns)
            read_first_token = ns["read_first_token"]
            tok_file = os.path.join(tmp, "token")
            with open(tok_file, "w", encoding="utf-8") as handle:
                handle.write("\n# rotated token\n\n  active-token-123  \nold-token-456\n")
            self.assertEqual(read_first_token(tok_file), "active-token-123")

        uninstall_sh = os.path.join(os.path.dirname(ADAPTERS_DIR), "uninstall.sh")
        with open(uninstall_sh, encoding="utf-8") as handle:
            code_lines = [line for line in handle.read().splitlines() if not line.lstrip().startswith("#")]
        self.assertNotIn("pkill -f", "\n".join(code_lines))


if __name__ == "__main__":
    unittest.main()
