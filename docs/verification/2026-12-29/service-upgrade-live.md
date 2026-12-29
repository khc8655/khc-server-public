# 软件升级真机记录（ADR-0028）

环境：测试节点 `arm1`（Ubuntu 24.04、aarch64、Tunnel 接入）。把分支上的 `khc_host.py` 拷到临时目录经 SSH 直接调用动词，节点上安装的 Agent 未改动。界面走查用接口打桩。

## 结果

- `pkg.status`：Caddy 2.11.4 → 2.11.9 可升级；cloudflared 2026.11.2 为手动装包、无源。
- `pkg.add-repo`：首次被 `pkg.cloudflare.com` 以 403 拒绝（urllib 默认 User-Agent）；设置 User-Agent 后成功，候选 2026.12.2。
- `pkg.upgrade caddy`：升到 2.11.9，脱离单元检查结果 `ok`，配置校验通过。
- `pkg.upgrade cloudflared`（控制通道）：升到 2026.12.2，隧道四条连接重新注册，经域名可达。
- 失败恢复：用临时单元模拟无法启动的程序，结果 `restored`，原程序写回并运行。

测试后临时单元与目录已删除。arm1 保留升级后的版本和 Cloudflare 软件源。没有验证：面板经 Agent 长任务发起升级、x86 节点、由 Caddy 承载控制通道的域名节点。
