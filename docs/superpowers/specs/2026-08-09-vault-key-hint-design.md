# Vault 密钥提示词 — 设计

**状态：** 已确认方案（2026-08-09）  
**范围：** 在现有 Phase 1 密钥流程上增加可选明文提示词  
**存储方案：** `app_config` 行 `user_key_hint`（明文）

---

## 1. 目标

用户在设置/修改密钥时可填写一句可选提示词；未解锁需要输入密钥时只读展示，帮助回忆，行为类似系统锁屏密码提示。

非目标：

- 不加密提示词（需未解锁可读）
- 不把提示词当密钥校验材料
- 不迁 Redis/COS 等业务凭据

---

## 2. 产品行为（已确认）

| 项 | 结论 |
|----|------|
| 是否必填 | **可选**；空 = 无提示 |
| 设置密钥 | 可填 |
| 输入密钥（解锁） | 有值则**只读**展示 |
| 修改密钥 | 预填当前值，可改；提交空串 = **清除**提示 |
| 重置为默认 / wipe-reset | **清空**提示 |

UI 说明：表单项旁短文案——提示会明文保存，不要写完整密钥。

---

## 3. 数据

表：`app_config`（已有）

| 字段 | 值 |
|------|-----|
| `id` | `user_key_hint` |
| `content` | 提示原文（trim 后）；无提示为 `""` |
| `note` | 固定说明，如：`用户密钥提示词（明文，可选）` |
| `update_at` | 10 位秒级时间戳 |

启动建库时**不必**强制 seed 该行；读时缺失视为无提示。首次写入用 upsert。

约束：

- 最大长度 **64**（字符，trim 后）；超长 → 400
- 允许任意非密钥语义文本；不做「是否像密码」检测

---

## 4. API

### `GET /vault/status`

现有字段不变，增加：

```ts
keyHint: string | null  // 无提示或未启用用户密钥时为 null
```

未启用用户密钥（`userKeyEnabled === false`）时一律返回 `keyHint: null`（即使库内残留旧值，读接口也隐藏；写路径在 reset/wipe 时已清空）。

### `POST /vault/set-key`

Body 增加可选：

```ts
hint?: string
```

行为：校验通过并完成设钥后，`upsert` 提示（缺省或只空白 → 存 `""` / 等价无提示）。

### `POST /vault/modify-key`

Body 增加可选：

```ts
hint?: string
```

行为：

- 字段**省略**：保留原提示不变  
- 字段存在（含 `""`）：trim 后写入；空串清除  

### `POST /vault/reset-to-default` / `POST /vault/wipe-reset`

成功后删除或清空 `user_key_hint`（`content=""` 或删行，读侧皆为 null）。

其余密钥 API（unlock / verify-key / lock）不变。

---

## 5. 服务层

在 `vaultDb` / `vaultService`：

- `getUserKeyHint(): string | null`
- `setUserKeyHint(hint: string): void`（内部 trim + 长度校验）
- `clearUserKeyHint(): void`

`setUserKey` / `modifyUserKey` / `resetToDefaultKey` / `wipeResetAfterFailures` 按 §4 调用。

---

## 6. 前端（`HomePage`）

1. **设置密钥** Modal：可选 `Form.Item`「密钥提示」`Input`（`maxLength={64}`）+ 次要说明文案。  
2. **输入密钥** Modal：`status.keyHint` 有值时用 `Typography.Text type="secondary"`（或 `Alert type="info"`）展示「提示：…」。  
3. **修改密钥** 步骤：表单增加 hint，打开时 `setFieldsValue({ hint: status.keyHint ?? "" })`；提交时始终带上 `hint`（可为空以清除）。  
4. `client/src/http/vault.ts`：`VaultStatus` 与 `setKey` / `modifyKey` 类型对齐。

---

## 7. 测试

`server/tests/vaultService.test.ts` 增补：

1. `setUserKey` 带 hint → status 返回该 hint；锁会话后仍可读。  
2. `modifyUserKey` 省略 hint → 不变；传 `""` → 清除。  
3. `resetToDefaultKey` / wipe 后 `keyHint` 为 null。  
4. 超长 hint → 抛 400。

---

## 8. 风险与说明

- 提示明文落盘：防的是「忘了想起来」，不是防本机读库。  
- 用户若把密钥写进提示，等于削弱用户密钥模式；靠 UI 文案提醒即可，不做强制拦截。
