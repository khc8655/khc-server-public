-- 短期一次性/有限次数的全流程引导脚本票据（ADR-0025）。
-- 注意 node_id 不加外键级联删除，保证删节点前生成的卸载引导链接在有效期内仍可拉取。
CREATE TABLE IF NOT EXISTS bootstrap_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  node_id TEXT,
  kind TEXT NOT NULL,
  script_enc TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 10,
  used_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bootstrap_tickets_expires_at
  ON bootstrap_tickets(expires_at);

CREATE INDEX IF NOT EXISTS idx_bootstrap_tickets_node_id
  ON bootstrap_tickets(node_id);

CREATE TABLE IF NOT EXISTS bootstrap_ticket_parts (
  ticket_id TEXT NOT NULL,
  part_idx INTEGER NOT NULL,
  part_text TEXT NOT NULL,
  PRIMARY KEY (ticket_id, part_idx)
);
