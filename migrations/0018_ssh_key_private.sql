-- 0018：SSH 密钥库支持托管加密私钥（MASTER_ENC_KEY AES-256-GCM；仅导入公钥时为 NULL）
ALTER TABLE ssh_keys ADD COLUMN private_key_enc TEXT;
