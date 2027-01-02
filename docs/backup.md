# 控制面灾备与密钥轮换

> 状态：现行 ｜ 最后核验：2027-01-02 ｜ 关联：apps/api/src/lib/crypto.ts、agent/khc/release_verify.py、docs/runbook/disaster-recovery.md
> 范围：控制面灾备（secrets 与 D1）与密钥轮换。节点配置存在 D1 里，不另做按节点的导出导入。

## 1. 控制面灾备（MASTER_ENC_KEY 与 D1，架构审查保命项）

**控制面自己的单点是 D1 + `MASTER_ENC_KEY`**（丢失 = 节点 token、全部应用配置、证书私钥、DNS 凭据全部不可解）。两件事必须做：

### 1.1 MASTER_ENC_KEY 离线备份

- `MASTER_ENC_KEY` 只存在于 Worker secret，`wrangler secret` **只能写入、不能回读**——丢失后没有任何恢复手段。
- **SOP**：每次 `npx wrangler secret put MASTER_ENC_KEY` 时，把输入值同步保存到离线介质（密码管理器 + 一份纸上/离线加密盘），两处异地存放；换值或轮换时同步更新离线备份并在本节记录日期。
- 丢失后果与补救：全部密文（节点 token、`app_configs`、证书、settings 凭据）不可解，只能重置 key 并逐节点重新录入（相当于全量重建）；宁可十分钟备份，不要走到这一步。

### 1.2 D1 导出（手动、低频、灾备用）

```bash
# 全库导出（对生产库只读；导出的是 SQL 文本，内含 AES-GCM 密文）
npx wrangler d1 export DB --remote --output backup-$(date +%Y%m%d).sql

# 核对：文件非空、含 nodes/app_configs/audit 等表的 INSERT
grep -c "INSERT INTO" backup-$(date +%Y%m%d).sql

# 自检：核对 keyId 与抽样解密（不输出明文；需要 MASTER_ENC_KEY / _PREVIOUS 环境变量）
node scripts/verify-backup.mjs backup-$(date +%Y%m%d).sql --key-id "${MASTER_ENC_KEY_ID:-k1}"
```

- **频率**：重大变更前后各一次（D1 迁移前必做，见 `docs/engineering/d1-migrations.md`）+ 低频定期（如每月）；不建 Cron，主人手动执行。
- **配套**：导出文件必须与 1.1 的 `MASTER_ENC_KEY` **同时**保存才有意义（导出物是密文）；两者合起来构成完整灾备。导出含全部配置密文与 audit，按密钥材料保管，不提交进仓库。
- **恢复**（灾难场景）：逐步操作与验证清单见 `docs/runbook/disaster-recovery.md`（Worker / D1 / 主密钥全丢重建）。一句话版：`npx wrangler d1 execute DB --remote --file=backup-*.sql` 回放（或按 d1-migrations.md 重建 schema 后回放数据），Worker secrets 用备份值重设，节点 Agent 不受影响（拉起即连）。
- 已有导出物示例：仓库根曾有 `backup-20261102.sql`（2026-11-02 生产验证导出，不入库）。

## 2. 密钥手动轮换 SOP（不做自动轮换）

> design-v3 §1.1 曾承诺节点 token `rotate_token` 双窗口自动轮换：**经拍板不实现**（低频面板不值得引入双 token 状态机复杂度），以本手动 SOP 替代。WireGuard peer 密钥轮换（rotate_peer）不受影响，仍走既有状态机。

| 密钥 | 何时轮换 | 手动步骤 | 影响 |
|---|---|---|---|
| 节点 token | 怀疑泄露 / 更换运维人 | ① 节点「设置 → Agent 与接入」点「重置令牌」；② 在节点上执行弹出的新安装命令 | 执行命令前节点与面板鉴权不通；应用配置保留；audit 留痕 |
| `rev_epoch`（节点纪元） | 无需手动轮换 | **自动**：重建节点 = 新纪元。Agent（≥0.1.13）发现 apply 纪元与已存不一致即自动清除 `appliedRev` 基线，重建后的低 rev 下发不会 409；`/state` 会短暂显示 `epochStale`（旧纪元），首次 apply 后自愈 | 恢复流程全自动，不再需要人工处理 rev 分叉 |
| `SESSION_SECRET` | 怀疑会话伪造 | `npx wrangler secret put SESSION_SECRET` | 全部已有会话立即失效，重新登录即可 |
| `ADMIN_PW_HASH` | 定期/泄露 | `node scripts/hash-password.mjs '<新密码>'` → `npx wrangler secret put ADMIN_PW_HASH` | 旧密码失效 |
| `MASTER_ENC_KEY` | 怀疑泄露 / 定期（A-11 起有平滑路径） | 见 §2.1 | 轮换窗口内零影响；存量行逐步重加密 |
| Ed25519 发布密钥对（`AGENT_RELEASE_PUBKEY`） | 怀疑私钥泄露 | `node scripts/generate-agent-release-key.mjs` 生成新钥对 → 更新 pubkey secret → 用新私钥重签清单（release.md §6.2 步骤 3）→ **同步改 `agent/khc/release_verify.py` 内置公钥（A-5）并出包** → 节点逐个升级 | 签名清单切换，发布通道短暂冻结；未换内置公钥的节点会拒绝新签清单的远程升级（fail-closed），可走人工 upgrade-command 兜底 |

> 2026-11-11 已按「方案 B：直接换钥」完成一次实际轮换（旧钥销毁 + 加密封存副本 + 双节点 0.1.39），完整顺序、中间态影响与回退步骤见 `docs/engineering/release.md` §7.4。

### 2.1 MASTER_ENC_KEY 平滑轮换（A-11：`enc:v2:<keyId>:` 前缀 + 旧钥回退）

密文自 0.2.x 起带 `enc:v2:<keyId>:` 前缀（`MASTER_ENC_KEY_ID`，缺省 `k1`），解密先试当前钥、失败回退 `MASTER_ENC_KEY_PREVIOUS`——轮换窗口内旧行照常可解，写入自动用新钥。步骤：

```bash
# ① 记下旧 key（离线备份里就有），生成并写入新 key，同时登记旧钥与 id
npx wrangler secret put MASTER_ENC_KEY            # 输入新值
npx wrangler secret put MASTER_ENC_KEY_PREVIOUS   # 输入旧值（只读回退用）
npx wrangler secret put MASTER_ENC_KEY_ID         # 输入 k2（每次轮换递增）
# 同步更新 1.1 的离线备份（新值 + 旧值各记一份）
```

② **存量行迁移**（不迁移也能用，只是每次读都多一次回退尝试）：每次面板上保存（节点 token 轮换、应用"保存并生效"、证书重传、CF DNS 凭据重存）都会用新钥重写该行，操作过的行即完成迁移。

③ **核对迁移完成**（D1 控制台执行；`k1` 换成被替换的 id）：

```sql
SELECT id FROM nodes        WHERE token_enc    LIKE 'enc:v2:k1:%' OR token_enc    NOT LIKE 'enc:%';
SELECT node_id, app FROM app_configs WHERE config_json LIKE 'enc:v2:k1:%' OR config_json NOT LIKE 'enc:%';
SELECT id FROM certificates WHERE cert_pem_enc LIKE 'enc:v2:k1:%' OR cert_pem_enc NOT LIKE 'enc:%';
SELECT key FROM settings    WHERE value_enc    LIKE 'enc:v2:k1:%' OR value_enc    NOT LIKE 'enc:%';
```

④ 四条查询全部为空后，删除旧钥：`npx wrangler secret delete MASTER_ENC_KEY_PREVIOUS`。此后密文仅当前钥可解，前缀 `k2` 可审计。

> 极早期的无前缀密文行（`iv.cipher` 裸格式）由 `NOT LIKE 'enc:%'` 一并暴露，同样在保存时重加密；明文行（更早期未加密的 config）也会命中该条件，重存一次即一并加密。
