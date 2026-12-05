-- 0017：节点主机位置（可选，支持 IP 自动识别回填与手动覆盖）
ALTER TABLE nodes ADD COLUMN location TEXT;
