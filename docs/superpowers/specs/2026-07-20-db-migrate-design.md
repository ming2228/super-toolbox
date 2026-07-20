# MySQL 数据库迁移功能设计

**日期：** 2026-07-20  
**状态：** 已确认（方案 1：纯 Node / mysql2 自研管线）  
**范围：** 源库 → 目标库迁移架构对象与可选表数据；仅 MySQL/MariaDB；连接不落盘；后台任务 + 进度/日志

---

## 1. 背景与目标

在 node-tools 工具集中新增「数据库迁移」页面，支持：

- 手动填写源库、目标库连接并测试连通
- 浏览源库对象：表（含预估行数、数据/索引大小）及视图、存储过程、函数、触发器、事件
- 按表勾选「迁结构」「迁数据」；非表对象独立勾选
- 后台异步执行迁移，前端轮询进度与迁移日志
- 目标已存在同名对象时跳过并记日志，不覆盖

遵循现有项目模式：Fastify 路由插件 + React 页面 + Axios HTTP 封装 + `Result<T>` 响应。

---

## 2. 架构

```
┌─────────────────────────────────────────────────────────┐
│  DbMigratePage (React + Ant Design)                     │
│  ├─ 步骤1：源/目标连接 + 测试                            │
│  ├─ 步骤2：表 / 非表对象勾选                             │
│  ├─ 步骤3：确认摘要                                      │
│  └─ 步骤4：进度 + 迁移日志                               │
└───────────────────────┬─────────────────────────────────┘
                        │ HTTP /dbMigrate/*
┌───────────────────────▼─────────────────────────────────┐
│  server/src/routes/dbMigrate.ts                         │
└───────────────────────┬─────────────────────────────────┘
                        │
        ┌───────────────┴───────────────┐
        ▼                               ▼
┌───────────────────┐           ┌─────────────────────┐
│ migrateJobStore   │           │ mysqlMigrateService │
│ 内存任务/日志      │           │ mysql2 连接与执行器  │
└───────────────────┘           └─────────────────────┘
```

### 2.1 新增文件

| 路径 | 职责 |
|------|------|
| `server/src/routes/dbMigrate.ts` | HTTP 路由：测连、列对象、建任务、查进度、取消 |
| `server/src/utils/mysqlMigrateService.ts` | mysql2 连接、元数据、DDL/数据迁移 |
| `server/src/utils/migrateJobStore.ts` | 进程内任务状态与日志 |
| `server/src/utils/mysqlDdlNormalize.ts` | DEFINER 规范化等 DDL 预处理（可与 service 同文件，实现时按体积拆分） |
| `client/src/pages/DbMigratePage.tsx` | 迁移 UI |
| `client/src/http/dbMigrate.ts` | API 封装 |
| `client/src/types/DbMigrate.d.ts` | 前端类型（可选，也可内联于 http 模块） |

### 2.2 修改文件

| 路径 | 变更 |
|------|------|
| `server/src/index.ts` | 注册 `dbMigrateRoutes`，前缀 `/dbMigrate`；SPA 路由加入 `/db-migrate` |
| `client/src/main.tsx` | 增加 `/db-migrate` 路由 |
| `client/src/pages/HomePage.tsx` | 菜单入口 |
| `client/src/http/index.ts` | 导出 dbMigrate API（若项目有统一出口） |
| `package.json` | 增加依赖 `mysql2` |

### 2.3 依赖

- `mysql2`（promise API）：连接、查询、批量写入

---

## 3. 连接与安全

- 连接字段：`host`、`port`（默认 3306）、`user`、`password`、`database`
- 每次手填，**不写入** `configStore` / `configs.json`
- 密码仅出现在请求体；迁移日志只记录 host、database、对象名，**不记录密码**
- 测连成功时返回 MySQL/MariaDB 版本字符串，便于用户确认环境

---

## 4. 对象选择规则

### 4.1 表

列表字段（来自 `INFORMATION_SCHEMA.TABLES`）：

- 表名、引擎、预估行数（`TABLE_ROWS`）、数据大小、索引大小、表注释

每张表两个独立勾选：

- **迁结构**：迁移 `CREATE TABLE`（含列、主键、表内索引、注释；外键稍后统一加）
- **迁数据**：分批复制行数据

规则：

- 仅结构、不数据：合法
- 勾选数据但未勾结构：若目标已有该表则只迁数据；若目标无表则 **自动补上结构迁移**，并在确认摘要中标明
- 支持按表名关键字过滤；「全选结构 / 全选数据 / 清空」

### 4.2 非表对象（独立勾选）

| 类型 | 来源（示意） |
|------|----------------|
| 视图 | `INFORMATION_SCHEMA.VIEWS` + `SHOW CREATE VIEW` |
| 存储过程 | `ROUTINES` type PROCEDURE + `SHOW CREATE PROCEDURE` |
| 函数 | `ROUTINES` type FUNCTION + `SHOW CREATE FUNCTION` |
| 触发器 | `TRIGGERS` + `SHOW CREATE TRIGGER` |
| 事件 | `EVENTS` + `SHOW CREATE EVENT` |

触发器展示所属表名。若勾选触发器但目标不存在所属表（且本次也未成功创建该表），记 **FAIL**（缺依赖），不静默当成「已存在跳过」。

### 4.3 执行顺序

1. 表结构（`CREATE TABLE`，去掉外键约束，保留表内索引）
2. 视图（简单多轮重试以缓解依赖；已存在则 SKIP；创建失败则 FAIL）
3. 函数 → 存储过程
4. 触发器
5. 事件
6. 外键（对结构迁移成功的表 `ALTER TABLE ADD CONSTRAINT`）
7. 表数据（仅勾选迁数据的表；执行期间目标会话可 `SET FOREIGN_KEY_CHECKS=0`）

### 4.4 冲突策略

目标库已存在同名对象：

- **一律跳过**，不 `DROP`、不覆盖
- 日志：`SKIP existing <type> <name>`
- 表结构被跳过但仍勾数据：在目标已有表上继续迁数据
- 表结构被跳过且目标实际无表（竞态/误判）：迁数据记 FAIL

### 4.5 数据写入策略

- 分批读取源表、写入目标（建议默认 batch size = 1000）
- 主键/唯一键冲突：统一使用 `INSERT IGNORE`，按 `affectedRows` 与批次行数差统计冲突/忽略行数并写警告日志
- 与「跳过已存在对象」一致：不覆盖已有行内容
- 大表不在第一版做并行多连接拷贝；单连接按批顺序写入

### 4.6 DDL 预处理

- 规范化或剥离 `DEFINER=...`（改为当前连接用户或移除），日志注明
- 其他明显不可移植片段按需记录警告；不在第一版做完整跨版本兼容矩阵

---

## 5. 任务模型与 API

### 5.1 任务（`migrateJobStore`）

| 字段 | 说明 |
|------|------|
| `id` | 任务 ID |
| `status` | `pending` \| `running` \| `completed` \| `failed` \| `cancelled` |
| `phase` | 当前阶段文案（如 `tables`、`views`、`data`） |
| `progress` | `{ done, total }` |
| `counts` | `{ success, skip, fail }` |
| `logs` | `{ ts, level, message }[]` |
| `createdAt` / `finishedAt` | 时间戳 |
| `error` | 致命错误摘要（可选） |

约束：

- 进程内内存存储；服务重启任务丢失（可接受）
- 同时最多 **1** 个 `running` 任务；再提交返回 429
- 日志保留最近约 **5000** 条；截断时追加一条提示
- 支持协作式取消：阶段间隙检查 `cancelled`

### 5.2 HTTP API

前缀：`/dbMigrate`。响应统一 `Result<T>`。

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/test-connection` | 测试连接，返回版本信息 |
| POST | `/objects` | 按源连接列出表与非表对象 |
| POST | `/jobs` | 创建并启动迁移任务，返回 `jobId` |
| GET | `/jobs/:id` | 进度、计数、日志（支持 `after` 游标增量） |
| POST | `/jobs/:id/cancel` | 请求取消 |

### 5.3 错误处理

| 情况 | 行为 |
|------|------|
| 连接失败 / 权限不足 | 任务 `failed`，日志写明原因 |
| 单对象执行失败 | 记 `FAIL`，**继续**后续对象 |
| 目标连接断开等不可恢复 | 任务整体 `failed` |
| 数据某一批发失败 | 重试 1 次；仍失败则该表 `FAIL`，继续下一表 |

---

## 6. 前端交互

- 路由：`/db-migrate`；首页卡片入口
- Ant Design 步骤条 + 暗色主题，与现有工具页一致
- 步骤 2：表用 Table（列含大小/行数 + 两列 Checkbox）；非表对象分 Tab 或分组 Checkbox 列表
- 步骤 4：约 1s 轮询；结束后停止；日志可复制、可下载 `.txt`

---

## 7. 测试

- 单元：执行顺序辅助逻辑、DEFINER 规范化、冲突跳过判定、日志截断、`after` 游标
- 集成（有 MySQL 时可选）：小库结构 + 少量数据冒烟；已存在对象跳过；数据冲突跳过计数

---

## 8. 明确不做（YAGNI）

- PostgreSQL / 跨引擎迁移
- 连接配置持久化、主密码解锁
- 覆盖删除（`DROP` 重建）、结构 diff / 增量 schema sync
- 多任务并行、任务历史落盘、断点续传
- 用户/权限迁移、分区表专项策略、主从复制
- 定时迁移、独立 CLI

---

## 9. 成功标准

1. 能连接两个 MySQL/MariaDB，列出表（含大小/行数）与非表对象并勾选
2. 可只迁结构、或结构+所选表数据
3. 目标已存在对象被跳过并出现在迁移日志中
4. 长任务有可观察进度与可下载日志，且不阻塞其他 API（异步任务）
5. 密码不落盘、不出现在日志文件内容中
