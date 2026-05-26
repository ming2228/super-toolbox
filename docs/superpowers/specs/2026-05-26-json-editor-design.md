# JSON 编辑器设计

**日期：** 2026-05-26  
**状态：** 待实现  
**方案：** A — `jsoneditor` 一体化（文本 + 树形双模式）

---

## 1. 背景与目标

现有 `/json-tools`（字符串工具）仅支持 JSON **格式化**（输入 → 服务端格式化 → 只读结果），无法满足持续编辑、树形可视化、多文件管理等需求。

新增独立页面 **JSON 编辑器**（`/json-editor`），提供：

- 左侧文件区：新建、导入（按钮 + 拖拽）、文件列表（无搜索）
- 右侧编辑区：树形 / 文本双模式同步编辑
- 工具栏：校验、格式化、压缩、复制到剪贴板、导出 JSON 文件
- 所有文件持久化到 **IndexedDB**（刷新后恢复）

## 非目标

- 左侧文件搜索 / 过滤
- 多文件同时并排编辑（仅单文件激活）
- 服务端 API（纯前端实现）
- 极大文件（超出浏览器 IndexedDB 磁盘配额）的持久化保障
- 与 `/json-tools` 合并或替换现有格式化 Tab

---

## 2. 页面与路由

| 项 | 值 |
|----|-----|
| 路由 | `/json-editor` |
| 首页入口 | 新增卡片「JSON 编辑器」 |
| 布局 | 左右分栏，左侧约 280px，右侧 flex 剩余宽度 |
| 主题 | 沿用 Ant Design 6 暗色主题（`theme.darkAlgorithm`） |

### 2.1 左侧 — 文件区

- **顶部操作**
  - `新建`：创建新文件，默认名 `untitled-1.json`（若重名则递增序号）
  - `导入`：`<input type="file" accept=".json,application/json" multiple>` 触发文件选择
- **拖拽**：将 `.json` 文件拖到左侧文件区（或整个左栏）批量导入
- **文件列表**
  - 单选：一次只激活一个文件，高亮当前项
  - 显示：文件名；编辑后短暂显示 dirty 圆点（写入 IndexedDB 成功后清除）
  - 项操作（hover 或右键菜单）：重命名、删除、导出单个文件
  - **无搜索框**
- **清空全部**（可选，列表底部或顶部更多菜单）：二次确认后清空 IndexedDB 并重置为空状态

### 2.2 右侧 — 编辑区

- **无选中文件时**：占位文案「请新建或导入 JSON 文件」
- **有选中文件时**
  - **顶部工具栏**：模式切换（树形 / 文本）、校验、格式化、压缩、复制、导出
  - **主体**：`jsoneditor` 实例（树形 ⇄ 文本模式切换，内容同步）
  - **校验错误**：`Alert type="error"` 展示 JSON 语法错误信息与位置（若 jsoneditor 提供）

---

## 3. 核心功能

| 功能 | 行为 |
|------|------|
| **新建** | 创建 `{ id, name: "untitled-N.json", content: "{}", updatedAt }`，激活并写入 IndexedDB |
| **导入** | 见 §3.1（小文件主线程校验；大文件 Worker 异步校验，避免阻塞 UI） |
| **校验** | 对当前文件内容执行 `JSON.parse`；成功 `message.success`；失败显示错误详情 |
| **格式化** | `JSON.stringify(JSON.parse(content), null, 2)`，写回 editor 与 files 状态 |
| **压缩** | `JSON.stringify(JSON.parse(content))` 单行，写回 editor 与 files 状态 |
| **复制** | 当前 JSON 字符串写入 `navigator.clipboard`；成功 `message.success`；失败 `message.error` |
| **导出** | `Blob` + `<a download="{filename}">` 下载当前文件 |
| **重命名** | 弹窗或行内编辑；更新 name 并持久化 |
| **删除** | 从列表移除；若删的是当前激活项，激活相邻项或 null |

**新建默认内容：** `{}`

**导入文件名：** 使用原始文件名；若与现有重名，追加 `(1)`、`(2)` 等后缀。

### 3.1 导入流程与大文件 Worker

导入时 `JSON.parse` 在主线程执行会阻塞 UI。复用并扩展现有 `jsonFormatAsync` / `jsonFormat.worker.ts` 方案：

**阈值：** 复用 `JSON_PREVIEW_INLINE_LIMIT`（96_000 字符，定义于 `client/src/utils/jsonFormatAsync.ts`）。  
`raw.length <= 阈值` → 主线程 `JSON.parse`；`raw.length > 阈值` → Worker 异步处理。

**流程：**

1. `FileReader.readAsText` 读取文件（异步，不阻塞渲染）
2. 按阈值分支：
   - **小文件**：主线程 `JSON.parse(raw)` → 成功则 `content = JSON.stringify(data, null, 2)` 加入列表
   - **大文件**：调用 `parseJsonImportAsync(raw)`（新增，见 §5.6）→ 显示 `Spin` + 「正在解析 {filename}…」→ Worker 内 `JSON.parse` + `JSON.stringify(data, null, 2)` 返回**完整**格式化内容（不截断）
3. 解析成功 → 加入 `files`、写入 IndexedDB、可选自动激活该文件
4. 解析失败 → `message.error('无效的 JSON 文件：{filename}')`，不加入列表
5. **批量导入**：多个文件串行处理（避免同时 spawn 多个 Worker）；每个文件独立 loading 提示

**与预览 Worker 的区别：** 现有 `formatJsonPreviewAsync` 为 Redis 预览设计，输出会截断至 `maxChars`。导入场景需新增 Worker 消息类型 `import`，返回完整 `content` 字符串，**不做截断**。

**限制说明：**

- Worker 解决的是 **parse 阻塞**；若文件体积极大，IndexedDB 写入仍可能 `QuotaExceededError`（少见），按 §4.4 提示用户
- 超大 JSON 载入 `jsoneditor` 树形模式可能仍较慢；导入成功后默认以 **文本（code）模式** 打开大文件（`content.length > JSON_PREVIEW_INLINE_LIMIT`），用户可手动切树形

---

## 4. IndexedDB 持久化

### 4.1 数据库

| 项 | 值 |
|----|-----|
| 库名 | `node-tools-json-editor` |
| 版本 | `1` |
| API | 原生 `indexedDB`（不新增 npm 依赖），封装于 `jsonEditorStorage.ts` |

### 4.2 Object Store

**`files`**（`keyPath: "id"`）

```typescript
interface JsonEditorFile {
  id: string;           // crypto.randomUUID()
  name: string;         // 如 "config.json"
  content: string;      // JSON 字符串
  updatedAt: number;    // Date.now()
}
```

索引：`updatedAt`（可选，便于按修改时间排序列表）

**`meta`**（`keyPath: "key"`）

```typescript
interface JsonEditorMeta {
  key: "activeFileId";
  value: string | null;
}
```

### 4.3 封装 API

```typescript
// client/src/utils/jsonEditorStorage.ts
openJsonEditorDb(): Promise<IDBDatabase>
listFiles(): Promise<JsonEditorFile[]>
getFile(id: string): Promise<JsonEditorFile | undefined>
putFile(file: JsonEditorFile): Promise<void>
deleteFile(id: string): Promise<void>
getActiveFileId(): Promise<string | null>
setActiveFileId(id: string | null): Promise<void>
clearAll(): Promise<void>   // 清空 files + 重置 meta
loadEditorState(): Promise<{ files: JsonEditorFile[]; activeFileId: string | null }>
```

### 4.4 读写策略

- **加载**：页面 mount 时 `loadEditorState()`；DB 打开失败或数据损坏时显示空列表（`console.warn`）
- **保存时机**：新建、导入、重命名、删除、切换文件前 flush 当前 editor 内容、编辑 onChange（debounce 300ms）
- **单文件更新**：编辑 debounce 后仅 `putFile` 当前文件，避免每次全量重写
- **dirty 指示**：debounce 窗口内显示圆点；persist 成功后清除
- **容量**：IndexedDB 配额通常为数百 MB～数 GB（因浏览器与磁盘空间而异）；`QuotaExceededError` 时 `message.error('存储空间不足，请删除部分文件或导出后清理')`，不覆盖旧数据
- **异步**：所有读写均为 Promise，页面初始加载显示 `Spin` 直至 `loadEditorState` 完成

### 4.5 切换文件

1. 从当前 jsoneditor 实例 `get()` / `getText()` 取内容写回 `files[activeFileId]`
2. `putFile` 当前文件 + `setActiveFileId` 新 id
3. 销毁并重建 jsoneditor（或 `set` / `setText` 加载新文件内容）

### 4.6 版本迁移

首版 `DB_VERSION = 1`，`onupgradeneeded` 创建 `files` 与 `meta`。后续 schema 变更递增版本号并在 upgrade 回调中迁移。

---

## 5. 技术方案（方案 A：jsoneditor）

### 5.1 依赖

```json
{
  "jsoneditor": "^10.x",
  "@types/jsoneditor": "^9.x"
}
```

另需引入 `jsoneditor/dist/jsoneditor.css`，并按项目暗色主题覆盖 CSS 变量/选择器。

### 5.2 组件结构

```
client/src/pages/JsonEditorPage.tsx          # 页面：Layout、状态、IndexedDB 同步
client/src/components/jsonEditor/
  FileListPanel.tsx                          # 左侧：新建、导入、拖拽、列表、重命名/删除
  JsonEditorPanel.tsx                        # 右侧：jsoneditor 封装、模式切换、工具栏
client/src/utils/jsonEditorStorage.ts        # IndexedDB 封装：CRUD、activeFileId、Quota 处理
client/src/utils/jsonFile.ts                 # 小文件 parse、format、minify、download、readFile
client/src/utils/jsonFormatAsync.ts          # 扩展 parseJsonImportAsync（大文件导入）
client/src/utils/jsonFormat.worker.ts        # 扩展 import 消息类型，返回完整 content
```

### 5.3 JsonEditorPanel 封装要点

- 初始化 `new JSONEditor(container, { mode: 'tree' | 'code', modes: ['tree', 'code'], onChange })`
- `code` 模式对应文本编辑；`tree` 模式对应树形编辑（jsoneditor 内置同步）
- 对外暴露 ref 方法：`getContent(): string`、`setContent(content: string)`、`validate(): ValidationError[]`
- 组件 unmount 时 `editor.destroy()`

### 5.4 路由与首页

- `client/src/main.tsx`：`<Route path="/json-editor" element={<JsonEditorPage />} />`
- `client/src/pages/HomePage.tsx`：`menuItems` 新增一项

### 5.5 后端

无新增 API；校验、格式化、压缩均在浏览器完成。

### 5.6 Worker 扩展（大文件导入）

**Worker 入参（import 模式）：**

```typescript
// jsonFormat.worker.ts 扩展
type JsonFormatWorkerIn =
  | { mode: "preview"; raw: string; maxChars: number }
  | { mode: "import"; raw: string };

type JsonImportWorkerOut =
  | { ok: true; content: string }   // JSON.stringify(data, null, 2)，完整不截断
  | { ok: false; error: string };
```

**主线程封装：**

```typescript
// jsonFormatAsync.ts 新增
export function parseJsonImportAsync(raw: string): Promise<{ content: string }> {
  // spawn Worker，postMessage { mode: "import", raw }
  // reject on worker error 或 { ok: false }
}
```

**校验按钮（可选一致）：** 当前打开文件 `content.length > JSON_PREVIEW_INLINE_LIMIT` 时，校验同样走 Worker，避免点击校验卡住。

---

## 6. 错误处理

| 场景 | 处理 |
|------|------|
| 导入非 JSON / 语法错误 | `message.error('无效的 JSON 文件：{filename}')`，不加入列表 |
| 大文件导入中 | 左侧/全局 `Spin`，禁用重复导入直到当前批次完成 |
| Worker 解析失败 | 同语法错误处理；`worker.terminate()` 释放 |
| 编辑中语法错误 | 校验按钮与 Alert 展示；树形模式可能部分受限（jsoneditor 默认行为） |
| 复制失败 | `message.error('复制失败')` |
| IndexedDB 配额超限 | 提示用户删除文件或导出，阻止写入 |
| 空文件列表 | 右侧显示占位，隐藏 editor |

---

## 7. UI 规范

- 全部使用 Ant Design 组件（`Button`、`List`、`Modal`、`Input`、`Alert`、`message` 等）
- 左侧列表可用 `List` + `Typography.Text`
- 拖拽区域：`onDragOver` preventDefault + 视觉反馈（边框高亮）
- jsoneditor 容器高度：`calc(100vh - 头部与工具栏高度)` 或 flex `flex: 1; minHeight: 0`

---

## 8. 测试要点（手动）

1. 新建文件 → 树形/文本编辑 → 刷新 → 内容与选中文件恢复
2. 导入多个 JSON（按钮 + 拖拽）→ 列表正确，非法文件被拒绝
3. 导入 >96KB JSON → UI 不卡死，显示 loading，解析成功后内容完整、默认 code 模式
4. 切换文件 → 两文件内容互不覆盖
5. 格式化 / 压缩 / 校验 / 复制 / 导出 均对当前激活文件生效
6. 重命名、删除、清空全部
7. IndexedDB 配额超限时错误提示（可选：DevTools → Application 模拟）

---

## 9. 参考

- 现有只读预览：`client/src/components/redis/JsonPreviewModal.tsx`
- 现有异步格式化：`client/src/utils/jsonFormatAsync.ts`
- 现有字符串工具（职责分离）：`client/src/pages/JsonToolsPage.tsx`
