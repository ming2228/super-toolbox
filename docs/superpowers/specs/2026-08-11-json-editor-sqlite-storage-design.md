# JSON 编辑器：IndexedDB 改为 SQLite 持久化

**日期：** 2026-08-11  
**状态：** 已确认  
**范围：** JSON 编辑器文件与「当前激活文件」改为服务端 SQLite（`app-store.db`）；前端经 REST 读写；去掉 IndexedDB 实现  
**非目标：** IndexedDB → SQLite 数据迁移、`created_at`、加密、多用户、服务端 JSON schema 校验、列表接口返回全文

---

## 1. 背景与目标

当前 `/json-editor` 将文件存在浏览器 IndexedDB（库名 `node-tools-json-editor`）：`id / name / content / updatedAt`，另用 meta 存 `activeFileId`。换浏览器、清站点数据会丢内容；也无法与项目其它本地数据一并备份。

目标：

- 内容落到项目 `.sqlite/app-store.db`，与现有 vault/账号同一库
- 表 `json_edit`：`id, update_at, name, json_text`；`name` 全局 UNIQUE
- 当前激活文件写入 `app_config`，key 为 `json_editor_active_file_id`
- 列表只返回元数据；打开文件再拉 `json_text`
- **不**从 IndexedDB 迁移旧数据；新存储从空开始

---

## 2. 数据模型

### 2.1 表 `json_edit`

建在 `app-store.db`（`vaultDb` / `ensureVaultDb` 初始化时 `CREATE TABLE IF NOT EXISTS`）。

| 字段 | 类型 | 约束 | 说明 |
|------|------|------|------|
| `id` | TEXT | PRIMARY KEY | 客户端生成 UUID（与现前端一致） |
| `update_at` | INTEGER | NOT NULL | Unix **秒**（对齐 `app_config` / 账号表） |
| `name` | TEXT | NOT NULL, UNIQUE | 重名由服务端拒绝 |
| `json_text` | TEXT | NOT NULL | 原文；允许非法 JSON（编辑中态） |

索引：`name` 的 UNIQUE 足够；列表按 `update_at DESC` 排序，不另建索引。

### 2.2 激活文件（`app_config`）

| 项 | 值 |
|----|-----|
| `id` | `json_editor_active_file_id`（常量，与 `user_key_*` 风格一致） |
| `content` | 当前文件 id；空字符串或缺失表示无 |
| `note` | `JSON 编辑器当前打开的文件 id` |
| `update_at` | 每次写入刷新 |

启动时可用 `INSERT OR IGNORE` 种子一行（`content` 为空），与现有 `app_config` 种子方式一致。

### 2.3 前端类型映射

继续使用 `JsonEditorFile`（`id, name, content, updatedAt`），仅在 HTTP 适配层转换：

- `content` ↔ `json_text`
- `updatedAt`（毫秒）↔ `update_at`（秒）× 1000

---

## 3. 架构

**方案：** 同库 Store + REST，前端去掉 IndexedDB。

```
JsonEditorPage
  → client/http/jsonEditor.ts
  → GET/POST/PUT/DELETE /jsonEditor/*
  → routes/jsonEditor.ts
  → jsonEditStore.ts + vaultDb (app-store.db)
```

- 新建 `server/src/utils/jsonEditStore.ts`（模式对齐 `redisAccountStore`）
- 新建 `server/src/routes/jsonEditor.ts`，在 `index.ts` 注册前缀 `/jsonEditor`
- `client`：用 API 实现替换 `jsonEditorStorage.ts` 的 IndexedDB；Vite 代理增加 `/jsonEditor`（勿与 SPA `/json-editor` 混淆）
- 删除 IndexedDB 专用逻辑；不读旧库

---

## 4. API

前缀：`/jsonEditor`。响应包在现有 `Result` 形态内。

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/jsonEditor/files` | 列表：`{id, name, update_at}[]`，按 `update_at` 降序；**不含** `json_text` |
| `GET` | `/jsonEditor/files/:id` | 全文：`{id, name, update_at, json_text}` |
| `POST` | `/jsonEditor/files` | 新建：body `{id, name, json_text}`；服务端写 `update_at` |
| `PUT` | `/jsonEditor/files/:id` | 更新：可改 `name` 和/或 `json_text`；刷新 `update_at` |
| `DELETE` | `/jsonEditor/files/:id` | 删除；若为当前 active 则清空 `app_config` 对应 content |
| `DELETE` | `/jsonEditor/files` | 清空全部文件，并清空 active（对应现有 `clearAll`） |
| `GET` | `/jsonEditor/active` | `{activeFileId: string \| null}` |
| `PUT` | `/jsonEditor/active` | body `{activeFileId: string \| null}` |

校验规则：

- `name`：必填、trim 后非空、长度 ≤ 255；UNIQUE 冲突 → 400「文件名已存在」
- 新建：`id` 必填；`id` 已存在 → 400；`json_text` 必填（允许 `"{}"`）
- 更新：`name` 与 `json_text` 至少提供一项
- GET/PUT/DELETE 单文件目标不存在 → 404
- `PUT /active`：非 null 且 id 不存在 → 400
- `GET /active`：若 content 指向已删文件 → 返回 `null` 并清空该 config（自愈）
- **不**校验 `json_text` 是否合法 JSON

---

## 5. 前端行为

保持现有 UX，仅换存储后端：

1. **进页：** `list` + `get active`；再对 active（或列表第一项）`get` 拉正文；无文件时保持现有空列表 UX
2. **切换文件：** flush 当前（debounce/立即 `PUT`）→ `PUT active` → `GET` 目标全文
3. **编辑：** 本地 state 即时更新；约 300ms debounce 后 `PUT` 全文；失败保留 dirty
4. **新建 / 导入 / 重命名 / 删除 / 清空：** 对应 POST/PUT/DELETE；导入仍在浏览器 parse/format 后 POST
5. **导出：** 当前文件可用编辑器内存；非当前文件需先 `GET` 再下载（列表无全文）
6. **重名：** 前端仍可先 `resolveUniqueFileName` 避重；服务端 UNIQUE 为最终防线

后端不可用时：进页加载失败提示；保存失败 `message.error` 且保持 dirty。

---

## 6. 错误处理摘要

| 情况 | 行为 |
|------|------|
| 校验失败 / 重名 | 400 + 明确中文文案 |
| 资源不存在 | 404 |
| SQLite / 磁盘错误 | 500；前端提示 |
| 网络失败 | 前端提示；dirty 不清除 |

---

## 7. 测试

对齐现有 `SQLITE_DIR` 临时目录 + `ensureVaultDb` / `closeVaultDb` 模式：

**Store（必做）**

- create + list：列表项无 `json_text`
- get：含 `json_text`
- rename 冲突 → 抛错/可映射为 400
- update 刷新 `update_at`
- delete 当前 active → active 变为 null
- clear all → 无文件且 active 为 null
- get active 指向已删 → null 并自愈

**路由：** 可选冒烟；前端适配层可单测字段映射。页面级以手动验证为主。

---

## 8. 明确不做

- IndexedDB 自动或一键迁移
- `created_at` 字段
- 独立 `json-editor.db`
- 列表带全文、服务端格式化/校验 JSON
- 加密存储、多用户隔离
