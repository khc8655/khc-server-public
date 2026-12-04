"""app-catalog 适配器：应用清单（manifest）执行通道。

契约（Worker 透传内置只读清单与 Ed25519 签名）：

- ``POST /apps/app-catalog/manifest_install`` / ``manifest_upgrade`` / ``manifest_uninstall``
  ``{"params": {"manifestId": "...", "manifest": {...}, "manifestSignature": {...}, "values": {...}}, "idempotencyKey": "..."}``（后台任务）。
- ``manifest_preflight`` / ``manifest_control`` / ``manifest_logs`` / ``manifest_installed``：同步动作。

安全边界：
- 仅执行 schema=2 且经 Ed25519 发布签名校验通过的清单（`khc.release_verify.verify_app_manifest_signature`）；
- 脚本写于 `/run/khc-agent/exec/` 隔离临时目录（属主 root，运行完即清理）；
- 参数走 ``KHC_PARAM_*`` 环境变量，不拼接 shell 命令；结果仅由子进程 stdout `KHC_RESULT=` 返回。
"""

from __future__ import annotations

from typing import Any, Mapping

from khc import Adapter, Ctx, action_params
from khc.app_manifests import (
    ManifestError,
    collect_manifest_statuses,
    control_manifest_units,
    manifest_capabilities,
    manifest_installed,
    manifest_preflight,
    read_manifest_access,
    read_manifest_logs,
    run_manifest,
)

APP_NAME = "app-catalog"
VERSION = "1.0.0"


class AppCatalog(Adapter):
    name = APP_NAME
    version = VERSION
    api = 1
    description = "应用目录：执行已签名的控制面内置应用清单（安装 / 升级 / 卸载 / 启停 / 日志）"
    requires_root = True
    capabilities = {
        "pkgInstall": True,
        "appManifest": manifest_capabilities(),
    }
    schema: dict[str, Any] = {}
    actions = {
        "manifest_preflight": {"mode": "sync", "write": False, "description": "应用清单安装/升级/卸载预检"},
        "manifest_install": {"mode": "task", "write": True, "description": "安装应用清单（后台任务）"},
        "manifest_upgrade": {"mode": "task", "write": True, "description": "升级应用清单（后台任务）"},
        "manifest_uninstall": {"mode": "task", "write": True, "description": "卸载应用清单（后台任务）"},
        "manifest_control": {"mode": "sync", "write": True, "description": "启停或重启声明的 systemd unit"},
        "manifest_logs": {"mode": "sync", "write": False, "description": "查看声明的 systemd unit 日志"},
        "manifest_access": {"mode": "sync", "write": False, "description": "按需读取已安装应用的访问凭据卡片"},
        "manifest_installed": {"mode": "sync", "write": False, "description": "查看已安装清单与单元/健康状态"},
    }

    def render(self, ctx: Ctx, config: Mapping[str, Any]) -> list:
        # 目录型适配器没有配置文件；plan/apply 不产生变更。
        return []

    def status(self, ctx: Ctx) -> dict[str, Any]:
        installed = collect_manifest_statuses(ctx)
        return {
            "installed": sorted(installed),
            "installedDetail": installed,
        }

    @staticmethod
    def _manifest_id(params: Mapping[str, Any]) -> str:
        manifest_id = params.get("manifestId") or params.get("id")
        if not isinstance(manifest_id, str) or not manifest_id.strip():
            raise ManifestError("缺少 manifestId")
        return manifest_id.strip()

    @staticmethod
    def _opt_str(params: Mapping[str, Any], key: str) -> str | None:
        val = params.get(key)
        return val if isinstance(val, str) else None

    def _run_manifest_action(self, ctx: Ctx, params: Mapping[str, Any], action: str) -> dict[str, Any]:
        manifest_id = self._manifest_id(params)
        values = params.get("values") if isinstance(params.get("values"), Mapping) else {}
        return run_manifest(
            ctx,
            manifest=params.get("manifest"),
            manifest_id=manifest_id,
            action=action,
            values=dict(values),
            instance=self._opt_str(params, "instance"),
            runtime_mode=self._opt_str(params, "runtimeMode"),
            runtime_user=self._opt_str(params, "runtimeUser"),
            runtime_password=self._opt_str(params, "runtimePassword"),
            manifest_signature=params.get("manifestSignature"),
            hook_outputs=params.get("hookOutputs"),
            hook_facts=params.get("hookFacts"),
            hooks_skipped=bool(params.get("hooksSkipped", False)),
        )

    def action_manifest_preflight(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        params = action_params(body)
        manifest_id = self._manifest_id(params)
        values = params.get("values") if isinstance(params.get("values"), Mapping) else {}
        stage = params.get("stage", "install")
        if not isinstance(stage, str):
            raise ManifestError("preflight stage 必须是字符串")
        return manifest_preflight(
            ctx,
            manifest=params.get("manifest"),
            manifest_id=manifest_id,
            instance=self._opt_str(params, "instance"),
            values=dict(values),
            stage=stage,
        )

    def action_manifest_install(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        return self._run_manifest_action(ctx, action_params(body), "install")

    def action_manifest_upgrade(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        return self._run_manifest_action(ctx, action_params(body), "upgrade")

    def action_manifest_uninstall(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        return self._run_manifest_action(ctx, action_params(body), "uninstall")

    def action_manifest_control(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        params = action_params(body)
        manifest_id = self._manifest_id(params)
        unit = self._opt_str(params, "unit")
        op = self._opt_str(params, "op")
        if not unit:
            raise ManifestError("缺少参数 unit")
        if not op:
            raise ManifestError("缺少参数 op")
        values = params.get("values") if isinstance(params.get("values"), Mapping) else None
        return control_manifest_units(
            ctx,
            manifest_id=manifest_id,
            instance=self._opt_str(params, "instance"),
            unit=unit,
            op=op,
            manifest=params.get("manifest"),
            values=dict(values) if values is not None else None,
        )

    def action_manifest_logs(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        params = action_params(body)
        manifest_id = self._manifest_id(params)
        unit = self._opt_str(params, "unit")
        if not unit:
            raise ManifestError("缺少参数 unit")
        values = params.get("values") if isinstance(params.get("values"), Mapping) else None
        return read_manifest_logs(
            ctx,
            manifest_id=manifest_id,
            instance=self._opt_str(params, "instance"),
            unit=unit,
            lines=params.get("lines"),
            manifest=params.get("manifest"),
            values=dict(values) if values is not None else None,
        )

    def action_manifest_access(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        params = action_params(body)
        manifest_id = self._manifest_id(params)
        return read_manifest_access(
            ctx,
            manifest_id=manifest_id,
            instance=self._opt_str(params, "instance"),
        )

    def action_manifest_installed(self, ctx: Ctx, body: Mapping[str, Any]) -> dict[str, Any]:
        params = action_params(body)
        manifest_id = params.get("manifestId") or params.get("id")
        if manifest_id is not None and (not isinstance(manifest_id, str) or not manifest_id.strip()):
            raise ManifestError("manifestId 非法")
        return manifest_installed(
            ctx,
            manifest_id=manifest_id.strip() if isinstance(manifest_id, str) else None,
            instance=self._opt_str(params, "instance"),
        )
