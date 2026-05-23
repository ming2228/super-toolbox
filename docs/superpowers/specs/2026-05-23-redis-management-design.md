# Redis 管理功能设计

**日期：** 2026-05-23  
**状态：** 已确认（方案 2）  
**范围：** Redis 连接管理、五种数据类型 CRUD、数据格式化展示；不含 WebSocket / MONITOR / Pub/Sub（方案 3，后续扩展）

---

## 1. 背景与目标

在 node-tools 工具集中新增 Redis 管理页面，支持：

- 前端填写连接信息，服务端加密持久化到 `configs.json`
- 多个命名连接，列表选择后使用
- Key 浏览：pattern 搜索 + SCAN 分页
- String / Hash / List / Set / ZSet 五种类型增删改查
- 值的多视图格式化（JSON 美化/压缩、纯文本、Hex）及按类型的表格/行编辑

遵循现有项目模式：Fastify 路由插件 + React 页面 + Axios HTTP 封装 + `Result<T>` 响应。

---

## 2. 架构

```
┌─────────────────────────────────────────────────────────┐
│  RedisPage (React + Ant Design)                         │
│  ├─ 连接管理（多命名连接）                               │
│  ├─ Key 浏览（pattern + SCAN 分页）                     │
│  └─ 值编辑（按类型分面板 + 格式化视图）                  │
└───────────────────────┬─────────────────────────────────┘
                        │ HTTP /redis/*
┌───────────────────────▼─────────────────────────────────┐
│  server/src/routes/redis.ts                             │
└───────────────────────┬─────────────────────────────────┘
                        │
        ┌───────────────┴───────────────┐
        ▼                               ▼
┌───────────────┐               ┌─────────────────┐
│ configStore   │               │ redisService    │
│ configs.json  │               │ (ioredis)       │
│ AES-256-GCM   │               │ 连接池 + CRUD   │
└───────────────┘               └─────────────────┘
```

### 2.1 新增文件

| 路径 | 职责 |
|------|------|
| `server/src/utils/configStore.ts` | 读写加密 `configs.json`，供 Redis 及后续工具共用 |
| `server/src/utils/redisService.ts` | ioredis 连接池、SCAN、各类型 CRUD |
| `server/src/routes/redis.ts` | HTTP 路由，参数校验，返回 `Result` |
| `client/src/pages/RedisPage.tsx` | Redis 管理 UI |
| `client/src/http/redis.ts` | API 封装 |
| `client/src/types/Redis.d.ts` | 前端类型定义 |
| `server/data/configs.json` | 运行时生成，不提交 git |

### 2.2 修改文件

| 路径 | 变更 |
|------|------|
| `server/src/index.ts` | 注册 `redisRoutes`，前缀 `/redis`；SPA fallback 排除 `/redis` |
| `client/src/main.tsx` | 路由 `/redis` |
| `client/src/pages/HomePage.tsx` | 首页入口卡片 |
| `client/src/http/index.ts` | 导出 `redis` |
| `.env.example` | 新增 `CONFIG_ENCRYPTION_KEY` |
| `.gitignore` | 忽略 `server/data/` |

### 2.3 依赖

- 服务端新增 `ioredis`、`@types/ioredis`（或 ioredis 自带类型）
- Node.js 内置 `crypto` 实现 AES-256-GCM + scrypt

---

## 3. 配置持久化与加密

### 3.1 存储位置

- 文件：`server/data/configs.json`
- 目录不存在时自动创建
- 加入 `.gitignore`，禁止提交敏感配置

### 3.2 数据结构

```json
{
  "version": 1,
  "security": {
    "masterPasswordEnabled": false,
    "masterPasswordSalt": "base64...",
    "masterPasswordVerifier": "base64..."
  },
  "redis": {
    "connections": [
      {
        "id": "uuid-v4",
        "name": "本地开发",
        "host": "127.0.0.1",
        "port": 6379,
        "db": 0,
        "username": "",
        "passwordEnc": "base64(iv+ciphertext+authTag)",
        "tls": false,
        "createdAt": "2026-05-23T00:00:00.000Z",
        "updatedAt": "2026-05-23T00:00:00.000Z"
      }
    ]
  }
}
```

- `passwordEnc`：AES-256-GCM 加密后的连接密码；空密码存空字符串
- 连接 `host`/`port`/`db`/`name` 明文存储（非高敏，便于列表展示）
- 后续其他工具配置可并列写入同一文件（如 `mysql`、`mongodb` 等顶层字段）

### 3.3 加密方案（用户选定：C）

| 层级 | 说明 |
|------|------|
| 环境变量 | `CONFIG_ENCRYPTION_KEY`（建议 32+ 字符随机串，写入 `.env.example` 占位） |
| 可选主密码 | 页面设置；启用后未解锁不可解密连接密码、不可执行 Redis 操作 |
| 算法 | AES-256-GCM；密钥派生：`scrypt(envKey + (masterPassword \|\| ""), salt, 32)` |
| 安全边界 | 防明文泄露、防误扫；非强对抗本机恶意软件同时读取 env 与 configs 的场景 |

### 3.4 主密码

- **设置：** 用户输入主密码 → 生成 salt + verifier（scrypt hash）写入 `security`
- **解锁：** `POST /redis/config/unlock` 校验主密码 → 成功后在内存中标记会话已解锁
- **锁定：** `POST /redis/config/lock` 清除内存解锁状态
- **未启用主密码：** 仅依赖 `CONFIG_ENCRYPTION_KEY` 即可读写配置

### 3.5 解锁会话

- 服务端内存 Map：`unlockToken -> { expiresAt }`
- 解锁成功返回 token，前端存 `sessionStorage`（非 localStorage）
- 请求头：`X-Config-Unlock-Token: <token>`
- TTL：30 分钟无操作过期；每次有效请求刷新 TTL
- 主密码未启用时不需要 token

### 3.6 敏感数据规则

- API **永不**返回解密后的连接密码
- 列表接口返回 `hasPassword: boolean` 代替明文
- 编辑连接时：密码留空表示「不修改原密码」

---

## 4. Redis 连接管理

### 4.1 连接池

- `redisService` 维护 `Map<connectionId, Redis>` 客户端实例
- 首次使用时按配置创建连接，成功后缓存
- 空闲 5 分钟自动 `disconnect` 并移出 Map
- 连接配置变更或删除时，主动关闭并移除对应客户端

### 4.2 连接字段

| 字段 | 必填 | 说明 |
|------|------|------|
| name | 是 | 显示名称，同文件内唯一 |
| host | 是 | 主机 |
| port | 是 | 端口，默认 6379 |
| db | 否 | 库索引，默认 0 |
| username | 否 | Redis 6+ ACL 用户名 |
| password | 否 | 连接密码 |
| tls | 否 | 是否 TLS，默认 false |

---

## 5. API 设计（前缀 `/redis`）

所有接口返回 `Result<T>`，与现有工具一致。

### 5.1 配置与安全

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/config/status` | `{ masterPasswordEnabled, unlocked, connections[] }` connections 不含密码 |
| POST | `/config/unlock` | `{ masterPassword }` → `{ token, expiresIn }` |
| POST | `/config/lock` | 清除解锁状态 |
| POST | `/config/master-password` | `{ masterPassword, confirmPassword }` 首次设置或修改 |
| DELETE | `/config/master-password` | 关闭主密码（需当前主密码验证） |

### 5.2 连接 CRUD

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/connections` | 连接列表 |
| POST | `/connections` | 新建 `{ name, host, port, db?, username?, password?, tls? }` |
| PUT | `/connections/:id` | 更新；password 空则保留原值 |
| DELETE | `/connections/:id` | 删除连接并关闭客户端 |
| POST | `/connections/:id/test` | PING 测试，不持久化缓存 |

### 5.3 Key 浏览

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/connections/:id/keys/scan` | `{ pattern?, cursor?, count? }` → `{ cursor, keys[], hasMore }` |

- 默认 `pattern: "*"`，`count: 50`
- 使用 `SCAN`，禁止 `KEYS *`

### 5.4 Key CRUD

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/connections/:id/keys/detail` | query: `key` → `{ key, type, ttl, value }` |
| POST | `/connections/:id/keys` | 新建 key（需指定 type） |
| PUT | `/connections/:id/keys` | 更新 key 值或 TTL |
| DELETE | `/connections/:id/keys` | query: `key` 删除整个 key |

**GET detail 返回 value 结构：**

```typescript
// string
{ type: "string", value: string, encoding?: "utf8" | "binary" }

// hash
{ type: "hash", value: Record<string, string> }

// list
{ type: "list", value: string[] }

// set
{ type: "set", value: string[] }

// zset
{ type: "zset", value: { member: string; score: number }[] }

// 公共
{ key, type, ttl: number } // ttl: -1 永不过期, -2 不存在
```

### 5.5 类型子操作（Hash / List / Set / ZSet 细粒度编辑）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/connections/:id/keys/hash/field` | `{ key, field, value }` 新增/覆盖字段 |
| DELETE | `/connections/:id/keys/hash/field` | `{ key, field }` |
| POST | `/connections/:id/keys/list/item` | `{ key, value, position?: "left"\|"right" }` |
| DELETE | `/connections/:id/keys/list/item` | `{ key, value }` 或 `{ key, index }` |
| POST | `/connections/:id/keys/set/member` | `{ key, member }` |
| DELETE | `/connections/:id/keys/set/member` | `{ key, member }` |
| POST | `/connections/:id/keys/zset/member` | `{ key, member, score }` |
| DELETE | `/connections/:id/keys/zset/member` | `{ key, member }` |

### 5.6 TTL

- 新建/更新 key 时可传 `ttl`（秒）；`ttl: 0` 或省略表示永不过期
- 更新 TTL 单独字段：`PUT` body 仅 `{ key, ttl }`

---

## 6. 前端 UI（RedisPage）

### 6.1 布局

三栏响应式布局（窄屏可折叠为 Tab）：

1. **左栏 · 连接管理**：连接列表、选中高亮、新建/编辑/删除/测试
2. **中栏 · Key 列表**：pattern 输入、扫描、分页加载更多、选中 key
3. **右栏 · 值编辑**：类型标签、TTL 显示/编辑、格式化工具栏、类型专属编辑器

### 6.2 连接表单（Modal）

- 字段：名称、Host、Port、DB、Username、Password、TLS 开关
- 按钮：测试连接、保存
- 编辑时密码 placeholder：「留空则不修改」

### 6.3 主密码

- 首次进入 Redis 页：若 `masterPasswordEnabled` 且未解锁，显示解锁 Modal
- 设置页入口（页面内小齿轮）：设置/修改/关闭主密码

### 6.4 格式化（方案 C）

**String：**

- 视图切换：JSON 美化 | JSON 压缩 | 纯文本 | Hex
- JSON 视图：非法 JSON 时显示校验错误，禁止切换为美化态
- 保存时按当前编辑视图写回（JSON 模式写 JSON 字符串，文本模式写原文）

**Hash：**

- Ant Design Table：field / value 列
- 行内编辑、新增行、删除行（调用 hash/field API）
- value 列支持 JSON 格式化按钮（仅影响展示，不改变存储）

**List：**

- 有序列表，每项一行 Input
- 顶部/底部插入、删除指定项

**Set：**

- 成员 Tag 列表 + 输入框添加
- 点击 Tag 关闭删除成员

**ZSet：**

- Table：score + member
- 行级增删改

### 6.5 新建 Key

- Modal：输入 key 名、选择类型、初始值、TTL
- 类型不同展示不同初始值表单

### 6.6 删除 Key

- Popconfirm 二次确认
- 显示 key 名与类型

---

## 7. 错误处理

| 场景 | 处理 |
|------|------|
| Redis 连接失败 | `Result.errorMsg("连接失败: ...")` |
| 认证失败 | 明确提示用户名/密码错误 |
| Key 不存在 | 404 风格 message |
| 类型不匹配 | 如用 Hash API 操作 String key，返回错误 |
| 未解锁 | 403，`请先解锁主密码` |
| 缺少 CONFIG_ENCRYPTION_KEY | 启动时不崩溃；首次访问 config API 返回配置错误提示 |
| SCAN 超时 | 可配置 commandTimeout 5s |

---

## 8. 安全说明

- `configs.json` 与 `server/data/` 不提交版本库
- 连接密码 AES 加密存储
- 解锁 token 仅内存 + 短期有效
- 主密码错误：5 次/分钟限流（同 IP）
- 本工具定位为**本地/内网开发辅助**，不建议暴露公网

---

## 9. 不在本期范围

- WebSocket 实时订阅（方案 3）
- Redis MONITOR / Pub/Sub
- 集群 / Sentinel 专用 UI（可连单节点，cluster 模式后续评估）
- 批量删除 key（后续可加）
- 导入/导出 RDB

---

## 10. 测试计划

### 10.1 单元测试（可选，优先手动）

- `configStore`：加密解密往返、主密码开关、密码空值
- `redisService`：各类型 value 序列化

### 10.2 集成验证（手动）

1. 无 `.env` key → 提示配置 `CONFIG_ENCRYPTION_KEY`
2. 新建连接 → 测试 → 保存 → 重启服务后仍可连接
3. 设置主密码 → 锁定 → 解锁 → CRUD
4. SCAN pattern `user:*` 分页
5. 五种类型：新建 → 读取 → 编辑 → 删除
6. String JSON 美化/Hex 切换
7. 删除连接后客户端断开

---

## 11. 决策记录

| 决策 | 选择 | 原因 |
|------|------|------|
| 实现方案 | 方案 2：configStore + redisService | 可扩展、边界清晰 |
| 连接配置方式 | 页面输入 + 服务端持久化 | 用户要求 |
| 加密 | 环境变量 + 可选主密码 | 用户选定 C |
| 连接数量 | 多个命名连接 | 用户选定 A |
| Key 浏览 | pattern + SCAN | 用户选定 A |
| 数据类型 | 五种全支持 | 用户选定 C |
| 格式化 | JSON/文本/Hex + 类型表格 | 用户选定 C |
| 实时功能 | 不做（方案 3 后续） | 用户确认 |
