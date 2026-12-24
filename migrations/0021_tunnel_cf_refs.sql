-- ADR-0026：面板经 Cloudflare API 建隧道 / 导入隧道后，记录 Cloudflare 侧引用，
-- 供删除时清理隧道与面板代建的 CNAME。只增不改：手工填 Token 的旧行全部为 NULL，
-- 面板永不删除这些行在 Cloudflare 侧的资源。
ALTER TABLE tunnels ADD COLUMN cf_tunnel_id TEXT;
ALTER TABLE tunnels ADD COLUMN cf_account_id TEXT;
ALTER TABLE tunnels ADD COLUMN credential_id TEXT;
ALTER TABLE tunnels ADD COLUMN zone_id TEXT;
ALTER TABLE tunnels ADD COLUMN dns_record_id TEXT;
