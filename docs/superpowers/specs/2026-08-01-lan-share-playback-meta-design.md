# 局域网共享：播放进度与封面元数据设计

**日期：** 2026-08-01  
**状态：** 已确认（方案 C：SQLite 进度/元数据 + 封面文件落盘；主键为文件内容 MD5）  
**范围：** 局域网共享视频的续播进度、自动封面、最近播放排序；服务端共用，全局域网设备可见

---

## 1. 背景与目标

局域网共享已支持按项目挂载目录、浏览与 Plyr 播放。需要：

- **播放进度**：服务端持久化，任意设备打开同一视频可续播
- **封面**：首次播放时浏览器截帧上传，列表展示
- **排序**：支持按最近播放时间排序（SQLite 查询）
- **改名稳定**：主键为**文件内容 MD5**，用户重命名视频后进度与封面仍关联

不把封面或进度写入 `configs.json`，也不写入用户媒体目录（避免再产生 sidecar 垃圾文件）。

---

## 2. 架构

```
┌──────────────────────────────────────────────────────────┐
│  LanShareBrowsePage + PlyrPlayer                         │
│  ├─ 列表附加：封面 URL / 进度百分比                       │
│  ├─ 打开：按 MD5 或路径缓存取 position 续播               │
│  ├─ 播放中：节流上报 position                            │
│  └─ 无封面：canvas 截帧 → 上传                            │
└────────────────────────────┬─────────────────────────────┘
                             │ HTTP /localFiles/meta/*
┌────────────────────────────▼─────────────────────────────┐
│  localFiles routes（扩展）                                │
└───────────────┬──────────────────────────┬───────────────┘
                ▼                          ▼
┌───────────────────────────┐  ┌────────────────────────────┐
│ mediaMetaStore (SQLite)   │  │ covers/{md5}.jpg (磁盘)    │
│ media-meta.db             │  │ server/data/localFiles/    │
└───────────────────────────┘  └────────────────────────────┘
```

### 2.1 新增 / 修改文件

| 路径 | 职责 |
|------|------|
| `server/src/utils/mediaMetaStore.ts` | SQLite 初始化、CRUD、路径缓存解析 |
| `server/src/utils/fileContentHash.ts` | 计算文件 MD5（流式） |
| `server/src/routes/localFiles.ts` | 增加 meta / cover 相关路由 |
| `client/src/http/localFiles.ts` | API 封装 |
| `client/src/components/PlyrPlayer.tsx` | 续播、进度上报、截帧回调 |
| `client/src/pages/LanShareBrowsePage.tsx` | 列表封面、进度展示、最近播放排序入口（若做） |
| 根 / server `package.json` | 依赖 `better-sqlite3`（及 `@types` 若需要） |

数据目录（与 `configs.json` 同属 `server/data`，可经 `CONFIG_STORE_DIR` 覆盖父目录）：

```
server/data/localFiles/
  media-meta.db
  covers/
    {md5}.jpg
```

### 2.2 依赖

- `better-sqlite3`：同步 API、适合本机工具进程内读写

---

## 3. 数据模型

### 3.1 表 `media_item`

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | TEXT PK | 文件内容 MD5（小写 hex） |
| `project_id` | TEXT NOT NULL | 局域网项目 id（`configs.json` 中项目） |
| `last_path` | TEXT NOT NULL | 最近逻辑路径：`{folderAlias}/{rel...}` |
| `size` | INTEGER NOT NULL | 字节数 |
| `mtime_ms` | INTEGER NOT NULL | 文件 mtime（毫秒） |
| `duration` | REAL | 时长（秒），可选 |
| `position` | REAL NOT NULL DEFAULT 0 | 播放进度（秒） |
| `position_updated_at` | TEXT | ISO8601，**最近播放排序** |
| `has_cover` | INTEGER NOT NULL DEFAULT 0 | 是否存在封面文件 |
| `created_at` | TEXT NOT NULL | |
| `updated_at` | TEXT NOT NULL | |

**约定：**

- 进度按 **项目隔离**：主键 `(project_id, content_md5)`
- 封面文件按 **content_md5** 命名（`covers/{content_md5}.jpg`），跨项目可复用同一张图
- API 媒体键字段名：`contentMd5`

```sql
CREATE TABLE media_item (
  project_id TEXT NOT NULL,
  content_md5 TEXT NOT NULL,
  last_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  duration REAL,
  position REAL NOT NULL DEFAULT 0,
  position_updated_at TEXT,
  has_cover INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, content_md5)
);
CREATE INDEX idx_media_path ON media_item(project_id, last_path);
CREATE INDEX idx_media_recent ON media_item(project_id, position_updated_at DESC);
```

### 3.2 路径缓存与 MD5

1. 打开视频：已知 `projectId`、逻辑 `path`、磁盘 `absPath`、`size`、`mtime_ms`
2. 查库：`project_id + last_path` 且 `size/mtime` 一致 → 复用 `content_md5`，**不重算**
3. 否则流式计算文件 MD5 → upsert；更新 `last_path/size/mtime`
4. 改名后：旧 `last_path` 对不上 → 打开时重算 MD5 → 命中原 `(project_id, content_md5)` → 进度/封面仍在，并刷新 `last_path`

大文件首次哈希可能较慢：可在响应中先返回 `hashing: true`，前端仍可播放；哈希完成后前端再拉取/绑定进度（实现阶段可选优化；MVP 可同步哈希并在 UI 显示短暂 loading）。

---

## 4. API

前缀仍为 `/localFiles`（与现有一致）。

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/meta/resolve` | body: `{ projectId, path }` → 解析/算 MD5，返回 `{ contentMd5, position, duration, hasCover, coverUrl? }` |
| `POST` | `/meta/progress` | body: `{ projectId, contentMd5, path, position, duration? }` → 更新进度 |
| `POST` | `/meta/cover` | multipart 或 raw JPEG：`projectId, contentMd5, file` → 写入 `covers/{md5}.jpg`，`has_cover=1` |
| `GET` | `/meta/cover/:contentMd5` | 返回封面图（无则 404） |
| `POST` | `/meta/batch` | body: `{ projectId, paths: string[] }` → 按 `last_path` 批量返回进度/是否有封面（列表用，不算 MD5） |
| `GET` | `/meta/recent?projectId=&limit=` | 最近播放列表 |

错误与越权：`path` 必须落在该项目已配置文件夹内（复用 `resolveProjectLocation`）；禁止任意路径读盘。

---

## 5. 前端行为

### 5.1 播放器（PlyrPlayer）

- 新增可选 props：`projectId`、`relPath`、`onMeta?`
- mount：`resolve` → 若 `position` 有效且未接近片尾（如 `position < duration - 15s` 且 `position > 5s`）则 `currentTime = position`
- `timeupdate` 节流（约 5s）+ `pause` / `beforeunload` / unmount 上报 `progress`
- `loadeddata` 后若 `!hasCover`：从 video 截帧（避开纯黑：可 seek 到 `min(1, duration*0.05)`）→ JPEG → 上传；成功后标记已有封面，避免重复传

### 5.2 浏览页

- 目录列表：`batch` 附加封面缩略图与进度条/百分比
- 可选：「最近播放」区块，调 `recent`
- 封面 `<img src={coverUrl}>`，失败则占位图标

---

## 6. 错误处理与边界

- 哈希/IO 失败：返回明确错误，不阻断原生播放（可无进度）
- 封面上传非 JPEG/过大：400；建议限制约 1～2MB
- 删除媒体文件：不主动删库记录（残留无害）；后续可加清理工具
- 并发写进度：以最后写入为准（better-sqlite3 单连接事务足够）

---

## 7. 测试

- `mediaMetaStore`：upsert 进度、改 `last_path` 后同 MD5 仍读到原进度
- `fileContentHash`：临时文件内容变更 → MD5 变
- 路径越界：`resolve` / `progress` 拒绝项目外路径

---

## 8. 非目标（本阶段不做）

- 服务端 ffmpeg 抽帧
- 多用户/多档案进度
- 自动扫描全库预哈希
- 写入视频同目录的 sidecar
