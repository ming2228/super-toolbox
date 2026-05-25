# Redis Key 树形浏览设计

**日期：** 2026-05-25  
**状态：** 已由 `2026-05-26-redis-key-tree-v2-design.md` 替代（v1 面包屑/扁平切换方案）  
**范围：** Keys 中栏树形导航（主视图）+ 可选扁平列表；连接级 Key 分隔符（默认 `:` 不落库）

---

## 1. 背景

Redis 的 key 为扁平字符串，无目录概念。常见命名约定用分隔符（默认 `:`）表达层级，如 `user:1001:profile`。管理工具据此在 UI 中展示虚拟文件夹。

当前 node-tools Redis 页为扁平 SCAN 列表。本设计在**不改动 SCAN 协议**的前提下，增加树形浏览：点文件夹即缩小 `pattern` 前缀并重新扫描。

---

## 2. 目标

- 树形为主视图；通过「显示全部 key」进入当前 pattern 下的扁平列表（滚动加载更多）
- 点文件夹 → 更新面包屑与 `pattern`（如 `user` → `user:*`）→ 重新 SCAN
- 可点击面包屑返回上级（`全部 > user > 1001`）
- 无分隔符的 key（如 `session`）在根级显示为叶子，与文件夹节点并列
- 连接可配置 Key 分隔符；**默认 `:` 不写入 configs.json**，仅非默认值持久化
- 扁平列表范围 = 当前 `pattern`（与面包屑一致）

## 非目标

- 服务端统计子节点数量 API
- 一次 SCAN 全库建树
- WebSocket / MONITOR

---

## 3. 分隔符存储

| 场景 | 行为 |
|------|------|
| 新建连接，表单默认 `:` | 提交时不带 `keyDelimiter` 字段 |
| 用户改为 `/` 等 | `configs.json` 存 `keyDelimiter: "/"` |
| 读取连接，无字段 | 前后端均按 `:` |
| 编辑连接，曾存 `/` | 表单回填 `/`；改回 `:` 保存时删除字段 |

校验：1～4 个字符，禁止仅空白。

---

## 4. 导航与 pattern

- 根：`pathSegments = []`，`pattern = *`
- 路径 `['user']`：`pattern = user:*`（分隔符插入处按连接配置）
- 路径 `['user','1001']`：`pattern = user:1001:*`
- glob 特殊字符（`*` `?` `[`）在路径段中转义后再拼入 pattern
- 用户手动修改搜索框并扫描：若与面包屑推导的 pattern 不一致，面包屑末级显示 **自定义**，仍按输入 pattern 扫描；点 `全部` 重置为 `*`

---

## 5. 树节点生成（基于已 SCAN 的 key）

对当前 `pathSegments` 得到前缀 `P`（如 `user:`，根为空）。

对每个完整 key：

1. 去掉前缀 `P` 得相对段 `R`
2. `R` 仍含分隔符 → 第一段为**文件夹名**（同层去重）
3. `R` 不含分隔符且非空 → **叶子**（完整 key）
4. 同层可同时存在文件夹 `user` 与叶子 `user`（存在 key `user` 与 `user:1` 时）

文件夹节点可显示「约 N 项」（仅统计当前已加载 key，非全库精确值）。

---

## 6. UI 结构（Keys 中栏）

```
[Breadcrumb: 全部 > user > 1001]
[Pattern 输入] [扫描]
[显示全部 key] / [返回树形]   ← 按 viewMode 切换
[Tree 或 Flat List]
```

- 默认 `viewMode = tree`
- 切换连接：重置 `pathSegments`、`pattern=*`、`viewMode=tree`、清空选中 key
- 叶子点击：加载 key 详情（现有逻辑）
- 文件夹点击：`pathSegments` 追加段 → 更新 pattern → `runScan(true)`

---

## 7. 后端改动

| 文件 | 变更 |
|------|------|
| `server/src/types/config.d.ts` | `RedisConnectionStored/Public/Input` 可选 `keyDelimiter?: string` |
| `server/src/utils/configStore.ts` | create/update：仅非 `:` 写入；update 改回 `:` 时 delete 字段；`toPublic` 透传 |

`redisService.scanKeys` **不变**。

---

## 8. 前端改动

| 文件 | 变更 |
|------|------|
| `client/src/types/Redis.d.ts` | `Connection` / `ConnectionInput` 可选 `keyDelimiter` |
| `client/src/utils/redisKeyTree.ts` | 前缀、pattern、glob 转义、建树 |
| `client/src/pages/RedisPage.tsx` | 面包屑、树、viewMode、与 SCAN 联动 |
| `client/src/App.css` | 树与面包屑样式 |
| 连接 Modal | 分隔符输入，默认 `:` |

---

## 9. 测试

- `server/tests/redisKeyTree.test.ts`：建树、pattern 往返、glob 转义、无分隔符 key、文件夹/叶子同名
- 手动：面包屑返回、显示全部 key、切换连接、自定义 pattern

---

## 10. 风险

- 分页 SCAN 下，未加载 key 对应的文件夹可能暂不出现（与多数桌面工具一致）
- 分隔符出现在 key 内容中间但非层级语义时，树形仅为展示约定
