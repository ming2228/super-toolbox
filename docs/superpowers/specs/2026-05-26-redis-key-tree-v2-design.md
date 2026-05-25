# Redis Key 树形浏览 v2 设计

**日期：** 2026-05-26  
**状态：** 已实现  
**替代：** `2026-05-25-redis-key-tree-design.md` 中的面包屑、pattern 导航、扁平列表切换  
**保留：** 连接级 `keyDelimiter`（默认 `:` 不落库）、无分隔符 key 为根级叶子、同名文件夹与叶子并存

---

## 1. 背景与问题

v1 实现采用「点文件夹 = 改 pattern + 面包屑导航 + 树/扁平切换」，与常见 Redis 工具习惯不符，使用成本高。

v2 目标：单一树形视图；文件夹就地展开；按层分页（展示项计数，非原始 key 数）；搜索框语义为「过滤」，空则全库。

---

## 2. 目标

- **仅树形**：移除面包屑、「显示全部 key / 返回树形」切换
- **就地展开**：点文件夹在树下展开子级，不改写搜索框内容
- **按层分页**：根级与每层子级规则相同——**文件夹占 1 个展示名额**，凑满 **100** 个展示项（文件夹 + 叶子）为一页；不足则继续 SCAN；`hasMore` 时显示「加载更多」按钮
- **不用滚动加载**：文件夹内外均不用滚到底自动加载；仅「加载更多」按钮
- **搜索框**：
  - 空：等价 `pattern=*`，浏览全库（按层展开）
  - 非空：按 glob pattern 过滤（沿用 `normalizeScanPattern`）
  - 占位符弱化「搜索」语义（如「过滤 key，留空显示全部」），**不展示** glob 说明文案
- **点文件夹 / 加载更多**：搜索框保持用户输入不变

## 非目标

- 一次 SCAN 全库建树
- 服务端子节点精确计数（总数仍基于已加载批次，文件夹名旁可不显示总数或标「部分」）
- WebSocket / MONITOR

---

## 3. 「100 条展示项」算法

对应当前层前缀 `P`（根为空字符串；展开路径 `["user","1001"]` 时 `P = "user:1001:"`，分隔符来自连接配置）。

1. 确定 SCAN 的 `MATCH`：
   - **搜索框空**且在某层：`MATCH = P + "*"`（段内 glob 转义）
   - **搜索框非空**：`MATCH = normalizeScanPattern(用户输入)`；展开子层时 SCAN 批次结果须**同时**满足 `key.startsWith(P)` 且匹配用户 pattern（服务端 glob 匹配）
2. 从 `cursor` 起循环 `SCAN`，直到：
   - 当前层展示项数量 ≥ `pageSize`（默认 **100**），或
   - `SCAN` 回到 `0`（无更多）
3. 对每个 key，取相对 `P` 的剩余部分 `R`：
   - `R` 含分隔符：第一段为文件夹名；**同层同名文件夹只占 1 个展示名额**（已出现则不再计数，但继续 SCAN 消耗原始 key）
   - `R` 不含分隔符：叶子节点，完整 key，占 1 个名额
4. 返回本页 `nodes`、`cursor`、`hasMore`

**示例（根级，pageSize=100）：** 一批 SCAN 到 30 个 `user:*` 不同后缀 → 计为 **1** 个文件夹 `user`，继续 SCAN 直到共 100 个展示项或扫完。

**同名文件夹与叶子：** 若存在 key `user` 与 `user:1`，同层展示文件夹 `user` 与叶子 `user`。

---

## 4. API

### `POST /redis/connections/:id/keys/scan-tree`

**请求体：**

```typescript
{
  pattern?: string;      // 空或未传 → 服务端按 * 处理
  prefixPath?: string[]; // 默认 []，已展开路径段，不含分隔符
  cursor?: string;       // 默认 "0"
  pageSize?: number;     // 默认 100，上限 200
}
```

**响应（`Result` 包裹）：**

```typescript
{
  nodes: Array<
    | { type: "folder"; name: string }
    | { type: "leaf"; key: string }
  >;
  cursor: string;
  hasMore: boolean;
}
```

**错误：** 连接不存在、未解锁等同现有 redis 路由。

**实现位置：** `server/src/utils/redisKeyTreeScan.ts`（新文件），`redisService` 提供 `getClient`，路由 `server/src/routes/redis.ts`。

**现有 `scanKeys`：** 保留，供其他场景；Keys 中栏改为只调 `scan-tree`。

---

## 5. 前端 UI

### 5.1 Keys 中栏布局

```
[过滤输入框]  [刷新/加载]   ← 无「扫描」强调文案，可用图标按钮
[新建 Key]
[Tree 根节点…]
[加载更多]                  ← 根级 hasMore 时
```

- 移除：面包屑、`pattern` 与路径联动、`显示全部 key`、glob 说明 `Text`
- 树：`Tree` + `loadData` 懒加载；展开文件夹请求 `scan-tree`（`prefixPath` = 该节点路径）
- 子列表末尾插入不可选节点「加载更多」，点击带当前节点 `cursor` 再请求并 **append** 子节点
- 叶子选中加载详情（沿用 `loadDetail`）

### 5.2 树节点 key 约定

- 文件夹：`folder:${prefixPath.join("/")}/${name}`（保证唯一）
- 叶子：`leaf:${fullKey}`
- 加载更多：`load-more:${folderNodeKey}`

### 5.3 状态

每节点（或集中 Map）存储：`children`、`cursor`、`hasMore`、`loading`。

连接切换：清空树、重置搜索框为空、清空选中 key。

### 5.4 连接分隔符

沿用 v1：`keyDelimiter` 仅非 `:` 写入 configs；新建连接表单默认 `:`。

---

## 6. 文件变更

| 路径 | 职责 |
|------|------|
| `server/src/utils/redisKeyTreeScan.ts` | SCAN 循环 + 按层聚合 + pageSize 截断 |
| `server/src/routes/redis.ts` | 注册 `scan-tree` |
| `server/tests/redisKeyTreeScan.test.ts` | 聚合与分页单测（可 mock SCAN） |
| `client/src/http/redis.ts` | `scanKeyTree` API |
| `client/src/types/Redis.d.ts` | 请求/响应类型 |
| `client/src/pages/RedisPage.tsx` | 重写 Keys 中栏树逻辑，删除 v1 导航状态 |
| `client/src/utils/redisKeyTree.ts` | 按需保留/调整（glob、前缀）；删除仅 v1 用的 `buildKeyTree(pathSegments)` 若无用 |

---

## 7. 测试

### 7.1 单测 `redisKeyTreeScan`

- 30 个 `user:*` → 1 folder，继续直到 100 项
- 满 100 截断且 `hasMore=true`
- SCAN 结束 `hasMore=false`
- 根级叶子 `session` 与文件夹 `user` 并存
- 非空 pattern + `prefixPath` 过滤
- glob 特殊字符段转义

### 7.2 手动

- 空过滤：根级加载更多、展开 `user`、子级加载更多
- 输入 `*session*`：树形结果、展开、加载更多
- 展开文件夹后搜索框内容不变
- 长 key 悬停气泡仍可用

---

## 8. 与 v1 的迁移

| v1 | v2 |
|----|-----|
| `navigateToPath` / 面包屑 | 删除 |
| `keysViewMode` flat/tree | 删除 |
| `pathSegments` + 全局 `keys` 单层树 | 按节点 children + `scan-tree` |
| `GET scan` 驱动 Keys 列表 | `POST scan-tree` |
| 滚到底加载（扁平） | 删除；统一「加载更多」 |

---

## 9. 风险与限制

- 同一文件夹名在多轮 SCAN 中首次出现时计入名额；后续同前缀 key 不再增加文件夹名额，但仍消耗 SCAN 进度——符合「30 条算 1 文件夹」需求
- 非空 pattern 下展开深层时，依赖服务端对 key 的 glob 过滤，复杂 pattern 可能较慢
- `pageSize` 过大增加单次响应时间；默认 100，接口上限 200
