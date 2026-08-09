# 腾讯 COS 多连接管理 — 设计

**状态：** 已确认（2026-08-09）  
**范围：** COS 从单一 `.env` 账号改为多连接（SQLite + vault 加密），UI 左右分栏对齐 Redis；右栏保留现有桶/文件能力。

---

## 1. 目标与非目标

### 目标

1. 支持建立/切换多个 COS 账号连接。
2. 布局：左栏连接管理，右栏现有 COS 功能（选桶、浏览、上传、链接、删除等）。
3. 连接存 `.sqlite/app-store.db` 表 `cos_account`；`secret_id` / `secret_key` 用现有 vault 加解密。
4. 自定义域名按**桶**配置，替代 `.env` 的 `COS_CDN_DOMAINS`。
5. 访问路径缓存仍留在**浏览器**（localStorage），不落库。
6. 不迁旧 `.env`；功能就绪后不再依赖 `COS_SECRET_*` / `COS_REGION` / `COS_CDN_DOMAINS` 作为运行门槛。

### 非目标

- 不改变 COS SDK 业务语义（列表/上传/签名 URL 等）。
- 不从 `.env` 自动导入旧密钥。
- 不把浏览路径写入 SQLite。

---

## 2. 已确认决策

| 项 | 结论 |
|----|------|
| 方案 | 对齐 Redis：同库表 + vault 加密 + 左右栏 |
| 表名 | `cos_account` |
| 密钥 | `secret_id_enc` / `secret_key_enc`，无 `has_secret*` |
| 自定义域名 | 按桶映射 JSON；元素 `{ name, type }` |
| 路径缓存 | 浏览器 localStorage（去掉曾设想的 `browse_cache_path` 列） |
| 未解锁 | 可 list 连接；写连接 / 调 COS API 需解锁（`VaultUnlockModal`） |
| `.env` | 不迁；做完后 COS 运行路径不依赖 |
| wipe/reset | 清空整张 `cos_account` |

---

## 3. 表结构

```sql
CREATE TABLE IF NOT EXISTS cos_account (
  id TEXT PRIMARY KEY NOT NULL,
  update_at INTEGER NOT NULL,
  name TEXT NOT NULL,
  secret_id_enc TEXT NOT NULL,
  secret_key_enc TEXT NOT NULL,
  custom_domain TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cos_account_name ON cos_account(name);
```

| 列 | 说明 |
|----|------|
| `id` | 雪花 ID 字符串 |
| `update_at` | 10 位 Unix 秒 |
| `name` | 连接显示名，唯一 |
| `secret_id_enc` / `secret_key_enc` | vault AES-GCM 密文；空串亦加密写入 |
| `custom_domain` | JSON 文本，见 §3.1 |

建表挂在 `ensureVaultDb` / `initSchema`（与 `redis_account` 同级）。

### 3.1 `custom_domain` 形状

```ts
type CosCustomDomainMap = Record<
  string, // Bucket 名，如 "example-1250000000"
  Array<{ name: string; type: string }> // type 如 "REST"；与 DomainRule.Type 对齐
>;
```

示例：

```json
{
  "example-1250000000": [
    { "name": "cdn.example.com", "type": "REST" }
  ]
}
```

无配置时存 `{}`。合并域名时：`Status` 视为 `ENABLED`，拼进 `getBucketDomain` 结果（行为对齐现 `COS_CDN_DOMAINS` 注入）。

---

## 4. 加密与 Vault 生命周期

- 写入：`vaultEncrypt` + `resolveActiveKeyMaterial()`。
- 读密钥（仅服务端建 COS 客户端时）：`vaultDecrypt`。
- 列表 DTO **不返回**解密后的 SecretId/SecretKey。
- `setUserKey` / `modifyUserKey`：重加密全部 `secret_*_enc`。
- `resetToDefaultKey` / `wipeResetAfterFailures`：`DELETE FROM cos_account`。
- 复用现有 `requireVaultUnlocked()` 与前端 `VaultUnlockModal`。

更新连接时：SecretId/SecretKey **留空表示不修改**（与 Redis 用户名/密码语义一致）。

---

## 5. 访问控制

| 操作 | 需 vault 解锁 |
|------|----------------|
| 连接列表 | 否 |
| 新建 / 更新 / 删除连接 | 是 |
| getService / list / upload / url / delete 等 COS API | 是 |

---

## 6. API

连接 CRUD（建议）：

- `GET /tencentCos/connections` — 公开字段：`id, name, updateAt`（及是否需要返回 customDomain 明文：是，域名非密钥，列表/编辑可带）  
- `POST /tencentCos/connections` — body: `name, secretId, secretKey, customDomain?`  
- `PUT /tencentCos/connections/:id` — 同上；密钥空串保留原值  
- `DELETE /tencentCos/connections/:id`

现有业务接口（`/getService`、`/list`、`/upload`、`/url`、`/getBucketDomain`、删除等）：

- 请求增加必填 **`connectionId`**
- 服务端：`requireVaultUnlocked` → 解密该连接密钥 → `new COS({ SecretId, SecretKey })`（可按 connectionId 短缓存实例，进程内可选）
- `getBucketDomain`：SDK 域名 + `custom_domain[bucket]` 合并

删除全局模块级 `cos` 单例及对 `process.env.COS_*` 的读取。

---

## 7. 前端

1. **布局**：左栏连接（对齐 `RedisPage` 密度），右栏迁入现有 `TencentCosPage` 主体；未选中连接时右栏空态。  
2. **连接 Modal**：名称、SecretId、SecretKey、按桶的自定义域名编辑（实现期可选：JSON 文本区或简易「桶 + 域名列表」表单；首期允许 JSON 编辑以控范围）。  
3. **解锁**：写连接与 COS 调用前，若 `userKeyEnabled && !unlocked` → `VaultUnlockModal`，成功后重试。  
4. **localStorage**：面包屑/选中域名等 key **带上 `connectionId`**，避免多连接串台；迁移或忽略旧无 connectionId 的 key。  
5. **HTTP 客户端**：所有 COS 业务请求附带当前 `connectionId`。

---

## 8. 拆除 `.env` COS 依赖

- 运行时不再读取 `COS_SECRET_ID` / `COS_SECRET_KEY` / `COS_REGION` / `COS_CDN_DOMAINS`。  
- `.env.example` / `CLAUDE.md` 中标注废弃或删除 COS 必填说明（实现计划任务内改文档）。  
- 不自动把旧 `.env` 写入 `cos_account`。

---

## 9. 测试

| 用例 | 期望 |
|------|------|
| CRUD + 密钥 round-trip | 解密正确；name 唯一 |
| 未解锁 list / 锁定 getService | list 200；业务 403 |
| 换钥后仍可 getService | 成功 |
| wipe/reset | 表空 |
| custom_domain 合并 | getBucketDomain 含自定义项 |
| 更新密钥留空 | 旧密钥保留 |

---

## 10. 风险

- 多连接下 localStorage 未带 connectionId 会串路径 —— 实现时必须改 key。  
- 按连接新建 COS 客户端，注意勿在日志打印 SecretKey。  
- wipe 会删光 COS 连接配置（含 custom_domain）—— 已确认与 Redis 一致可接受。
