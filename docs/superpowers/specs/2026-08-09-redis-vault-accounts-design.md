# Redis 连接迁入 Vault SQLite — 设计

**状态：** 已确认（2026-08-09）  
**范围：** Redis 连接从 `configs.json` 迁到 `.sqlite/app-store.db` 表 `redis_account`；账号密码用现有 vault 加解密；废除 Redis 主密码 / `CONFIG_ENCRYPTION_KEY` 门槛；解锁 UI 抽成可复用组件。

---

## 1. 目标与非目标

### 目标

1. 用 SQLite 表 `redis_account` 管理 Redis 连接（不再用 JSON 存 Redis）。
2. **用户名 + 密码** 经现有 vault 模块（`vaultEncrypt` / `vaultDecrypt` + `resolveActiveKeyMaterial`）加密落盘。
3. 列表可不解锁查看元数据；写凭据 / 真正连接时要求 vault 已解锁，并弹出可复用解锁组件。
4. 移除 Redis「安全设置 / 主密码」链路；做完后清理 `configs.json` 中 `redis` + `security`。
5. **不迁移**旧 `passwordEnc` 数据；上线后旧连接作废，用户重新添加。

### 非目标

- 不迁 `localFiles`（暂留 `configs.json`）。
- 不改 Redis 键树 / 五类型编辑等业务能力（仅换存储与鉴权门槛）。
- 不强制删除 `.env` 里的 `CONFIG_ENCRYPTION_KEY` 字符串（仅去掉 Redis 对其的运行依赖）。

---

## 2. 已确认决策

| 项 | 结论 |
|----|------|
| 库文件 | `.sqlite/app-store.db`（与 `app_config` / `cipher_store` 同库） |
| 表名 | `redis_account` |
| 加密范围 | 用户名 + 密码；`name/host/port/db/tls/key_delimiter` 明文 |
| 未解锁 | 可 list；create/update 凭据 / connect 需解锁 |
| 解锁 UI | 封装可复用组件（首页 + Redis 共用 `/vault/unlock`） |
| 旧数据 | 不迁；功能完成后删除 JSON 中 redis/security |
| 旧主密码 UI | 整段移除 |
| wipe / reset-to-default | **清空整张 `redis_account`** |
| `create_at` | **不要**；仅 `update_at` |
| `key_delimiter` | 保留，明文可空（空 = 默认 `:`） |

---

## 3. 表结构

```sql
CREATE TABLE IF NOT EXISTS redis_account (
  id TEXT PRIMARY KEY NOT NULL,
  update_at INTEGER NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  db INTEGER NOT NULL DEFAULT 0,
  tls INTEGER NOT NULL DEFAULT 0,
  key_delimiter TEXT,
  username_enc TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  has_username INTEGER NOT NULL DEFAULT 0,
  has_password INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_redis_account_name ON redis_account(name);
```

| 列 | 说明 |
|----|------|
| `id` | 雪花 ID，字符串（TEXT） |
| `update_at` | 10 位 Unix 秒 |
| `name` | 连接显示名，唯一 |
| `host` / `port` / `db` / `tls` | 连接参数；`tls` 为 0/1 |
| `key_delimiter` | Key 树分隔符；NULL 或空表示默认 `:`；最长 4 |
| `username_enc` / `password_enc` | vault AES-GCM 密文；空用户名/空密码加密空串后写入（列 NOT NULL） |
| `has_username` / `has_password` | 明文 0/1，供未解锁列表展示 |

建表挂在现有 `ensureVaultDb` / schema 初始化路径（与 `cipher_store` 同级幂等 `CREATE IF NOT EXISTS`）。

---

## 4. 加密与换钥

- 写入：`vaultEncrypt(plain, resolveActiveKeyMaterial())`
- 读取连接用：`vaultDecrypt(enc, resolveActiveKeyMaterial())`
- 默认密钥模式：无用户密钥时用设备派生密钥，无需弹窗。
- 用户密钥已启用且会话无效：写/连返回 403；前端弹解锁组件。
- **换钥**（`setUserKey` / `modifyUserKey`）：在现有 `reencryptAllCiphers` 之外，遍历 `redis_account`，解密 `username_enc`/`password_enc` 再用新密钥加密写回，刷新 `update_at`。
- **`resetToDefaultKey` / `wipeResetAfterFailures`**：`DELETE FROM redis_account`（整表清空），与「重置清空已存加密凭据」一致。

---

## 5. 访问控制

| 操作 | 是否要求 vault 解锁 |
|------|---------------------|
| 列表、读取公开元数据 | 否 |
| 新建连接、更新（含改用户名/密码）、删除 | 是 |
| 建立 Redis 连接 / 执行命令 | 是 |

服务端辅助：

- `requireVaultUnlocked()`：用户密钥启用且未解锁 → 403 + 稳定错误文案（如「请先解锁密钥」）。
- 列表 DTO **永不**返回解密后的 username/password。  
- 未解锁时无法解密判断「是否有用户名/密码」，故表增加明文标志列（写时按明文是否非空更新；换钥不改）：

| 列 | 说明 |
|----|------|
| `has_username` | INTEGER 0/1 |
| `has_password` | INTEGER 0/1 |

---

## 6. API

仍使用 `/redis` 前缀，语义对齐现有前端，替换存储实现。

- `GET /redis/connections`（或现有等价 list）：无需解锁；返回公开字段 + `hasUsername`/`hasPassword`/`updateAt`。
- `POST /redis/connections`：需解锁；body 含 name/host/port/db/tls/keyDelimiter/username/password。
- `PUT /redis/connections/:id`：需解锁；`password` 缺省或空表示不修改密码。
- `DELETE /redis/connections/:id`：需解锁。
- 业务命令路由：取连接时解密，未解锁 403。

删除：

- `/redis/config/unlock`、`set-master-password`、`remove-master-password`、依赖 `CONFIG_ENCRYPTION_KEY` 的 status 门槛（Redis 专用）。
- 前端 `redis_unlock_token`、安全设置 Modal、解锁主密码 Modal。

Vault status 仍由 `/vault/status` 提供；Redis 页订阅/拉取 vault 状态决定是否弹解锁组件。

---

## 7. 前端

1. **`VaultUnlockModal` 组件**（建议 `client/src/components/VaultUnlockModal.tsx`）  
   - Props：`open` / `onCancel` / `onUnlocked`  
   - 表单：密钥、不活跃超时（与首页一致）  
   - 成功：调 `vault.unlock`，`onUnlocked()`，由调用方继续原操作  
   - 首页「输入密钥」改为使用该组件（行为不变）

2. **RedisPage**  
   - 去掉安全设置 / 主密码  
   - list 不拦；create/save/connect 前若 `userKeyEnabled && !unlocked` → 打开 `VaultUnlockModal`，成功后重试  
   - 连接表单仍含 Key 分隔符

---

## 8. 雪花 ID

- 服务端轻量 snowflake（64-bit → 十进制字符串），进程内 worker 固定或取自配置默认值。  
- 不强制新 npm 依赖；可放 `server/src/utils/snowflake.ts`。  
- 碰撞：同进程单调；多进程同毫秒靠 worker/sequence 位区分（单机工具足够）。

---

## 9. 拆除 `configs.json` Redis 部分

功能切换完成后：

1. 读写路径不再读 `cfg.redis` / `cfg.security`。  
2. 启动或一次性 cleanup：若存在 `redis`/`security` 键则剔除并写回（保留 `localFiles` + `version`）。  
3. `configStore` 收缩为 localFiles（及通用 load/save）或拆分文件；删除 Redis 主密码与 `passwordEnc` 辅助函数。  
4. `cryptoHelper`：若仅被 Redis 旧链路使用则可删或保留给其它用途（以当时引用为准）。

---

## 10. 测试

| 用例 | 期望 |
|------|------|
| CRUD round-trip | 用户名/密码加解密正确；name 唯一约束 |
| 未解锁 list | 200，无明文密码 |
| 未解锁 create/connect | 403 |
| 解锁后 create/connect | 成功 |
| modifyUserKey | 旧连接仍可解密 |
| wipe / resetToDefault | `redis_account` 行数为 0 |
| key_delimiter | 默认省略；非默认持久化 |

---

## 11. 风险

- 用户密钥模式下未解锁只能看元数据，不能连——符合预期。  
- wipe 会删光 Redis 连接配置（含 host 等明文）——已确认接受。  
- 与旧 `configs.json` 连接不兼容——已确认不迁。
