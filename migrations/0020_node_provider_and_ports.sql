-- 0020：节点云厂商提供商（provider）与已开放端口池声明（open_ports_json），均为可选列
ALTER TABLE nodes ADD COLUMN provider TEXT;
ALTER TABLE nodes ADD COLUMN open_ports_json TEXT;
