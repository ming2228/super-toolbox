# 局域网共享播放进度与封面 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为局域网共享视频提供服务端共用的播放进度、自动封面与最近播放排序；用文件内容 MD5 关联，改名不丢元数据。

**Architecture:** `better-sqlite3` 存 `media_item`（主键 `project_id + content_md5`）；封面 JPEG 落盘 `server/data/localFiles/covers/{md5}.jpg`；`/localFiles/meta/*` API；浏览页批量挂载进度/封面，Plyr 续播并节流上报、无封面时截帧上传。

**Tech Stack:** Fastify 5, better-sqlite3, React 19, Ant Design 6, Plyr, Axios, TypeScript, node:test

**Spec:** `docs/superpowers/specs/2026-08-01-lan-share-playback-meta-design.md`

## Global Constraints

- 进度/封面存服务端，局域网设备共用；不写用户媒体目录，不把图片塞进 JSON/SQLite BLOB
- 主键语义：`(project_id, content_md5)`；封面文件名：`{content_md5}.jpg`
- 路径必须经 `resolveProjectLocation` 校验，禁止越权读盘
- 列表 `batch` 只按 `last_path` 匹配，不算 MD5；打开视频时 `resolve` 才哈希（路径+size+mtime 命中则跳过）
- 续播：`position > 5` 且 `position < duration - 15`（无 duration 时仅要求 `position > 5`）
- 进度上报节流约 5s；暂停/卸载再写一次
- 响应统一 `Result<T>`；API 挂在现有前缀 `/localFiles`
- 测试用 `node --import tsx --test`；可用 `CONFIG_STORE_DIR` 隔离数据目录

---

## File Structure

| 文件 | 职责 |
|------|------|
| `server/src/utils/fileContentHash.ts` | 流式计算文件 MD5 |
| `server/src/utils/mediaMetaStore.ts` | SQLite 打开/建表、resolve、progress、cover、batch、recent |
| `server/src/routes/localFiles.ts` | 注册 `/meta/*` 路由 |
| `server/tests/fileContentHash.test.ts` | MD5 测试 |
| `server/tests/mediaMetaStore.test.ts` | 改路径同 MD5 仍续进度 |
| `client/src/http/localFiles.ts` | meta API 封装 |
| `client/src/components/PlyrPlayer.tsx` | 续播、上报、截帧 |
| `client/src/pages/LanShareBrowsePage.tsx` | 列表封面/进度、最近播放 |

**修改：** 根目录 `package.json`（依赖 `better-sqlite3`）

**数据目录：** `{CONFIG_STORE_DIR\|\|server/data}/localFiles/media-meta.db` 与 `covers/`

---

### Task 1: 安装 better-sqlite3 + 文件 MD5 工具

**Files:**
- Modify: `package.json`
- Create: `server/src/utils/fileContentHash.ts`
- Create: `server/tests/fileContentHash.test.ts`

**Interfaces:**
- Produces: `export async function md5File(absPath: string): Promise<string>` — 返回小写 hex

- [ ] **Step 1: 安装依赖**

Run:
```bash
npm install better-sqlite3
npm install -D @types/better-sqlite3
```

Expected: `package.json` dependencies 含 `better-sqlite3`。

- [ ] **Step 2: 写失败测试**

Create `server/tests/fileContentHash.test.ts`:
```typescript
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "md5-"));
});

afterEach(() => {
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("md5File", () => {
	it("hashes file contents and changes when content changes", async () => {
		const {md5File} = await import("../src/utils/fileContentHash.js");
		const f = path.join(tmp, "a.bin");
		fs.writeFileSync(f, "hello");
		const h1 = await md5File(f);
		assert.equal(h1.length, 32);
		assert.equal(h1, h1.toLowerCase());
		fs.writeFileSync(f, "hello!");
		const h2 = await md5File(f);
		assert.notEqual(h1, h2);
	});
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `node --import tsx --test server/tests/fileContentHash.test.ts`  
Expected: FAIL（模块不存在）

- [ ] **Step 4: 实现 md5File**

Create `server/src/utils/fileContentHash.ts`:
```typescript
import crypto from "crypto";
import fs from "fs";

export function md5File(absPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("md5");
		const stream = fs.createReadStream(absPath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}
```

- [ ] **Step 5: 跑测试确认通过**

Run: `node --import tsx --test server/tests/fileContentHash.test.ts`  
Expected: PASS

- [ ] **Step 6: Commit**（仅当用户要求提交时执行）

```bash
git add package.json package-lock.json server/src/utils/fileContentHash.ts server/tests/fileContentHash.test.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): add file MD5 helper and better-sqlite3

EOF
)"
```

---

### Task 2: mediaMetaStore（SQLite）

**Files:**
- Create: `server/src/utils/mediaMetaStore.ts`
- Create: `server/tests/mediaMetaStore.test.ts`

**Interfaces:**
- Consumes: `md5File(absPath)`
- Produces:
  - `export interface MediaItemRow { projectId: string; contentMd5: string; lastPath: string; size: number; mtimeMs: number; duration: number | null; position: number; positionUpdatedAt: string | null; hasCover: boolean; }`
  - `export function getLocalFilesDataDir(): string`
  - `export function getCoverAbsPath(contentMd5: string): string`
  - `export async function resolveMediaItem(input: { projectId: string; lastPath: string; absPath: string; size: number; mtimeMs: number }): Promise<MediaItemRow>`
  - `export function updateProgress(input: { projectId: string; contentMd5: string; lastPath: string; position: number; duration?: number | null }): MediaItemRow`
  - `export function markHasCover(projectId: string, contentMd5: string): void`
  - `export function batchByPaths(projectId: string, paths: string[]): MediaItemRow[]`
  - `export function listRecent(projectId: string, limit: number): MediaItemRow[]`
  - `export function closeMediaMetaDb(): void`（测试用）

- [ ] **Step 1: 写失败测试**

Create `server/tests/mediaMetaStore.test.ts`:
```typescript
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmpDir: string;
let mediaFile: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-meta-"));
	process.env.CONFIG_STORE_DIR = tmpDir;
	mediaFile = path.join(tmpDir, "clip.mp4");
	fs.writeFileSync(mediaFile, "video-bytes-aaa");
});

afterEach(async () => {
	const {closeMediaMetaDb} = await import("../src/utils/mediaMetaStore.js");
	closeMediaMetaDb();
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmpDir, {recursive: true, force: true});
});

describe("mediaMetaStore", () => {
	it("keeps progress after path rename when content md5 matches", async () => {
		const {
			resolveMediaItem,
			updateProgress,
			batchByPaths
		} = await import("../src/utils/mediaMetaStore.js");

		const st = fs.statSync(mediaFile);
		const a = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/old-name.mp4",
			absPath: mediaFile,
			size: st.size,
			mtimeMs: st.mtimeMs
		});
		updateProgress({
			projectId: "p1",
			contentMd5: a.contentMd5,
			lastPath: "movies/old-name.mp4",
			position: 123.5,
			duration: 600
		});

		const renamed = path.join(tmpDir, "clip-renamed.mp4");
		fs.renameSync(mediaFile, renamed);
		mediaFile = renamed;
		const st2 = fs.statSync(mediaFile);
		const b = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/new-name.mp4",
			absPath: mediaFile,
			size: st2.size,
			mtimeMs: st2.mtimeMs
		});
		assert.equal(b.contentMd5, a.contentMd5);
		assert.equal(b.position, 123.5);
		assert.equal(b.lastPath, "movies/new-name.mp4");

		const batch = batchByPaths("p1", ["movies/new-name.mp4"]);
		assert.equal(batch.length, 1);
		assert.equal(batch[0].position, 123.5);
	});
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --import tsx --test server/tests/mediaMetaStore.test.ts`  
Expected: FAIL

- [ ] **Step 3: 实现 mediaMetaStore**

Create `server/src/utils/mediaMetaStore.ts` 要点：

```typescript
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";
import {md5File} from "./fileContentHash.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getLocalFilesDataDir(): string {
	const root = process.env.CONFIG_STORE_DIR || path.join(__dirname, "../../data");
	return path.join(root, "localFiles");
}

export function getCoverAbsPath(contentMd5: string): string {
	return path.join(getLocalFilesDataDir(), "covers", `${contentMd5}.jpg`);
}

// getDb(): 确保目录存在；打开 media-meta.db；PRAGMA journal_mode=WAL；
// CREATE TABLE media_item (… PRIMARY KEY (project_id, content_md5)) + 两个 INDEX（见 spec）

// resolveMediaItem:
// 1) SELECT by project_id + last_path；若 size/mtime 一致 → 返回（可把 has_cover 与磁盘文件存在性对齐）
// 2) 否则 md5File(absPath)；INSERT ON CONFLICT(project_id, content_md5) DO UPDATE SET last_path,size,mtime_ms,updated_at
// 3) 返回行

// updateProgress: UPSERT position/duration/position_updated_at/last_path
// markHasCover: UPDATE has_cover=1
// batchByPaths: WHERE project_id=? AND last_path IN (…)
// listRecent: WHERE project_id=? AND position_updated_at IS NOT NULL ORDER BY position_updated_at DESC LIMIT ?
// closeMediaMetaDb: db.close(); db=null
```

行映射注意：SQLite `has_cover` 0/1 ↔ boolean；时间用 `new Date().toISOString()`。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --import tsx --test server/tests/mediaMetaStore.test.ts`  
Expected: PASS

- [ ] **Step 5: Commit**（仅当用户要求提交时执行）

```bash
git add server/src/utils/mediaMetaStore.ts server/tests/mediaMetaStore.test.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): add SQLite media meta store keyed by content MD5

EOF
)"
```

---

### Task 3: `/localFiles/meta/*` 路由

**Files:**
- Modify: `server/src/routes/localFiles.ts`

**Interfaces:**
- Consumes: `getLocalFilesProjectById`, `resolveProjectLocation`, `mediaMetaStore.*`, `getCoverAbsPath`
- Produces HTTP:
  - `POST /meta/resolve` `{ projectId, path }` → MediaItem + `coverUrl?`
  - `POST /meta/progress` `{ projectId, contentMd5, path, position, duration? }`
  - `POST /meta/cover` multipart fields `projectId`, `contentMd5` + file
  - `GET /meta/cover/:contentMd5.jpg` 或 `/:contentMd5` → image stream
  - `POST /meta/batch` `{ projectId, paths: string[] }`
  - `GET /meta/recent?projectId=&limit=`

辅助：

```typescript
function coverUrlFor(md5: string, hasCover: boolean): string | undefined {
  return hasCover ? `/localFiles/meta/cover/${md5}` : undefined;
}

function assertProjectFile(projectId: string, relPath: string) {
  const project = getLocalFilesProjectById(projectId);
  if (!project) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
  const located = resolveProjectLocation(project, relPath);
  if ("kind" in located) throw Object.assign(new Error("路径不能为空"), {statusCode: 400});
  const st = fs.statSync(located.absPath);
  if (!st.isFile()) throw Object.assign(new Error("不是文件"), {statusCode: 400});
  return {project, located, st};
}
```

- [ ] **Step 1: 在 `localFilesRoutes` 中于 `/:project` 通配路由之前注册所有 `/meta/*` 路由**

`resolve` 示例逻辑：
```typescript
fastify.post("/meta/resolve", async (request) => {
  try {
    const body = request.body as {projectId: string; path: string};
    const {located, st} = assertProjectFile(body.projectId, body.path);
    const row = await resolveMediaItem({
      projectId: body.projectId,
      lastPath: body.path.replace(/\\/g, "/").replace(/^\/+/, ""),
      absPath: located.absPath,
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs)
    });
    return Result.ok({
      ...publicRow(row),
      coverUrl: coverUrlFor(row.contentMd5, row.hasCover)
    });
  } catch (err) {
    return wrapError(err);
  }
});
```

`progress`：先 `assertProjectFile`，再校验 body.contentMd5 与 resolve 结果一致（或允许客户端已持有的 md5，但仍校验文件存在），然后 `updateProgress`。

`cover`：使用已有 multipart；限制 mimetype `image/jpeg`；写入 `getCoverAbsPath`；`markHasCover`。

`GET /meta/cover/:contentMd5`：若文件不存在 404；否则 `reply.type("image/jpeg").send(fs.createReadStream(...))`。

`batch`：规范化 paths 后 `batchByPaths`，每项附 `coverUrl`。

`recent`：`listRecent(projectId, Math.min(Number(limit)||20, 100))`。

- [ ] **Step 2: 手动冒烟（或临时脚本）**

Run server，对已有项目某 mp4：
```bash
curl -s -X POST http://localhost:3000/localFiles/meta/resolve -H "Content-Type: application/json" -d "{\"projectId\":\"<id>\",\"path\":\"<alias>/file.mp4\"}"
```
Expected: `code:200`，含 `contentMd5`、`position`。

- [ ] **Step 3: Commit**（仅当用户要求提交时执行）

```bash
git add server/src/routes/localFiles.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): expose media meta and cover HTTP APIs

EOF
)"
```

---

### Task 4: 前端 API 封装

**Files:**
- Modify: `client/src/http/localFiles.ts`

**Interfaces:**
- Produces:
  - `export interface MediaMeta { contentMd5: string; lastPath: string; position: number; duration: number | null; hasCover: boolean; coverUrl?: string }`
  - `resolveMediaMeta(projectId, path)`
  - `saveMediaProgress(body)`
  - `uploadMediaCover(projectId, contentMd5, blob: Blob)`
  - `batchMediaMeta(projectId, paths)`
  - `listRecentMedia(projectId, limit?)`
  - `mediaCoverUrl(contentMd5)` → `apiUrl(/localFiles/meta/cover/${md5})`

- [ ] **Step 1: 在 `localFiles.ts` 增加类型与方法**

```typescript
export interface MediaMeta {
	contentMd5: string;
	lastPath: string;
	position: number;
	duration: number | null;
	hasCover: boolean;
	coverUrl?: string;
}

export function resolveMediaMeta(projectId: string, path: string) {
	return defaultInstance.post<MediaMeta>(BASE + "/meta/resolve", {projectId, path});
}

export function saveMediaProgress(body: {
	projectId: string;
	contentMd5: string;
	path: string;
	position: number;
	duration?: number | null;
}) {
	return defaultInstance.post<MediaMeta>(BASE + "/meta/progress", body);
}

export function uploadMediaCover(projectId: string, contentMd5: string, blob: Blob) {
	const fd = new FormData();
	fd.append("projectId", projectId);
	fd.append("contentMd5", contentMd5);
	fd.append("file", blob, "cover.jpg");
	return defaultInstance.post<{ok: boolean}>(BASE + "/meta/cover", fd);
}

export function batchMediaMeta(projectId: string, paths: string[]) {
	return defaultInstance.post<MediaMeta[]>(BASE + "/meta/batch", {projectId, paths});
}

export function listRecentMedia(projectId: string, limit = 20) {
	return defaultInstance.get<MediaMeta[]>(
		BASE + `/meta/recent?projectId=${encodeURIComponent(projectId)}&limit=${limit}`
	);
}

export function mediaCoverUrl(contentMd5: string): string {
	return apiUrl(`/localFiles/meta/cover/${encodeURIComponent(contentMd5)}`);
}
```

把新方法挂到 `export default { ... }`。

注意：`defaultInstance` 对 FormData 不要强行设 `Content-Type: application/json`（若 axios 实例有默认 header，上传时删除 Content-Type 让浏览器补 boundary）。

- [ ] **Step 2: Commit**（仅当用户要求提交时执行）

---

### Task 5: PlyrPlayer 续播 / 进度 / 截帧

**Files:**
- Modify: `client/src/components/PlyrPlayer.tsx`

**Interfaces:**
- Consumes: `resolveMediaMeta`, `saveMediaProgress`, `uploadMediaCover`
- Props 扩展：
```typescript
type PlyrPlayerProps = {
  src: string;
  autoPlay?: boolean;
  projectId?: string;
  relPath?: string; // alias/rel...
};
```

- [ ] **Step 1: 在创建 video / Plyr 后增加 meta 逻辑**

伪代码（写入 effect 内，依赖 `[autoPlay, src, projectId, relPath]`）：

```typescript
let contentMd5: string | null = null;
let coverUploaded = false;
let lastSent = 0;

const report = (pos: number, dur: number | null) => {
  if (!projectId || !relPath || !contentMd5) return;
  void localFiles.saveMediaProgress({
    projectId,
    contentMd5,
    path: relPath,
    position: pos,
    duration: dur
  });
};

const tryCaptureCover = async (videoEl: HTMLVideoElement) => {
  if (!projectId || !contentMd5 || coverUploaded) return;
  try {
    const w = videoEl.videoWidth;
    const h = videoEl.videoHeight;
    if (!w || !h) return;
    const canvas = document.createElement("canvas");
    const maxW = 480;
    const scale = Math.min(1, maxW / w);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    if (!blob) return;
    const r = await localFiles.uploadMediaCover(projectId, contentMd5, blob);
    if (r.code === 200) coverUploaded = true;
  } catch {
    // ignore
  }
};

if (projectId && relPath) {
  void localFiles.resolveMediaMeta(projectId, relPath).then(async (res) => {
    if (res.code !== 200 || !res.result) return;
    contentMd5 = res.result.contentMd5;
    coverUploaded = res.result.hasCover;
    const pos = res.result.position;
    const dur = res.result.duration;
    const canResume =
      pos > 5 && (dur == null || dur <= 0 || pos < dur - 15);
    const applyResume = () => {
      if (!canResume || !player) return;
      try {
        player.currentTime = pos;
      } catch {
        // ignore
      }
    };
    player?.on("loadedmetadata", applyResume);
    // 若已 ready 也可立即 applyResume
    if (!coverUploaded) {
      player?.on("playing", () => {
        window.setTimeout(() => void tryCaptureCover(video), 400);
      });
    }
  });
}

// Plyr timeupdate / pause：
player.on("timeupdate", () => {
  const now = Date.now();
  if (now - lastSent < 5000) return;
  lastSent = now;
  report(player.currentTime, player.duration || null);
});
player.on("pause", () => report(player.currentTime, player.duration || null));

// cleanup: report once; remove listeners
```

- [ ] **Step 2: LanShareBrowsePage 传入 props**

```tsx
<PlyrPlayer
  key={playing}
  src={fileUrl(project, playing)}
  autoPlay
  projectId={/* 需要用 route 反查 id：见 Task 6 */}
  relPath={playing}
/>
```

若浏览页目前只有 `project` route 字符串：在 Task 6 加载项目列表或 `resolve` 改为同时接受 `projectRoute`（见下）。

**API 微调（推荐，减少前端查 id）：** `resolve` / `progress` / `batch` / `recent` / `cover` 的 `projectId` 改为也接受 **项目 route**（与浏览 URL 一致）。在路由层：`const project = getLocalFilesProjectById(id) || getLocalFilesProjectByRoute(id)`。计划按此实现，浏览页继续用 route 字符串即可。

- [ ] **Step 3: 浏览器手测**  
打开某视频 → 拖到中间 → 刷新 → 应从中间续播；列表应逐渐出现封面。

- [ ] **Step 4: Commit**（仅当用户要求提交时执行）

---

### Task 6: 浏览页封面、进度、最近播放

**Files:**
- Modify: `client/src/pages/LanShareBrowsePage.tsx`
- Modify: `server/src/routes/localFiles.ts`（若 Task 3 未做 route 别名解析，此处补齐）

- [ ] **Step 1: 路由接受 projectId 或 project route**

在 meta 路由入口：
```typescript
function getProjectOrThrow(idOrRoute: string) {
  const p =
    getLocalFilesProjectById(idOrRoute) ||
    getLocalFilesProjectByRoute(idOrRoute);
  if (!p) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
  return p;
}
// assertProjectFile 内用 getProjectOrThrow，写入 DB 时用 project.id（稳定 id，不是 route）
```

**重要：** SQLite `project_id` 存 **项目 UUID**（`project.id`），请求里可传 route；resolve 后写成 `project.id`。

- [ ] **Step 2: 列表加载后 batch**

在 `load` 成功拿到 `entries` 后：
```typescript
const filePaths = entries
  .filter((e) => e.type === "file")
  .map((e) => joinPath(relPath, e.name));
if (filePaths.length && project) {
  const metaRes = await localFiles.batchMediaMeta(project, filePaths);
  // 建成 Map<path, MediaMeta>，表格列增加封面与进度
}
```

表格「名称」列前增加 64px 封面；文件行显示小进度（如 `12:34` 或百分比）。

- [ ] **Step 3: 项目根增加「最近播放」**

当 `!relPath`（或仅项目根文件夹列表页）时：
```typescript
const recent = await localFiles.listRecentMedia(project, 12);
```
展示可点击条目 → `navigate(sharePagePath(project, item.lastPath))`。

- [ ] **Step 4: Plyr 传入 `projectId={project}`（route）与 `relPath={playing}`**

- [ ] **Step 5: 手测**  
列表有封面/进度；最近播放可点；改视频文件名后再打开仍续播（需重新打开以触发 MD5 resolve）。

- [ ] **Step 6: Commit**（仅当用户要求提交时执行）

---

### Task 7: 回归测试与收尾

- [ ] **Step 1: 跑全部服务端测试**

Run: `npm test`  
Expected: 全部 PASS（含新增 MD5 / mediaMeta 测试）

- [ ] **Step 2: 确认 `.gitignore` 忽略运行时库文件（若需要）**

若 `server/data/` 已忽略则无需改；确认 `*.db` / `localFiles/covers` 不会被提交。

- [ ] **Step 3: 对照 spec 清单**

- [x] SQLite + 封面文件  
- [x] MD5 主键（项目内）  
- [x] resolve / progress / cover / batch / recent  
- [x] 续播与节流上报  
- [x] 首次播放截帧  
- [x] 列表展示与最近播放  

---

## Self-Review (plan author)

1. **Spec coverage:** 进度、封面、MD5、batch、recent、续播阈值、不写媒体目录 — 均有对应 Task。  
2. **Placeholder scan:** 无 TBD；Task 3/5 含关键逻辑与接口形状。  
3. **Type consistency:** DB 用 `project.id`；HTTP 可传 id 或 route；API 字段 `contentMd5`；封面路径 `/localFiles/meta/cover/:contentMd5`。
