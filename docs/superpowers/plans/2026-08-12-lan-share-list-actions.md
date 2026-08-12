# LAN Share List Actions & Folder Zip Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `/share/:project` use explicit Play/View/Download buttons (no row auto play/download), preview media in modals, and download folders via async zip jobs that delete the temp archive after transfer.

**Architecture:** Extend `/localFiles` with `isImage` on listings, a dedicated attachment download route, and an in-memory zip-job store (`archiver` → temp file → poll → stream → delete). Rewrite `LanShareBrowsePage` action column + Modal/Image preview; keep folder row navigation.

**Tech Stack:** Fastify, Node `fs`/`os`/`path`, `archiver`, React + Ant Design, existing `PlyrPlayer` / `localFiles` HTTP client, Node test runner (`node --import tsx --test`).

**Spec:** `docs/superpowers/specs/2026-08-12-lan-share-list-actions-design.md`

## Global Constraints

- Folder row click still navigates; Download is a separate button.
- Video Play opens a Modal with `PlyrPlayer`; remove top-of-page inline player.
- Image View uses in-page lightbox; source is inline `fileUrl` (not attachment).
- File deep links show buttons only — no auto play/download.
- Folder zip: async job + progress, then download; delete zip after transfer or 30‑minute TTL.
- Dedicated download route: `GET /localFiles/download/:project/*`.
- Zip jobs are in-memory only (lost on process restart).
- Non-goals: image gallery prev/next, zip encryption UI, recent-list buttonization.

## File structure

| File | Responsibility |
|------|----------------|
| `server/src/utils/localFilesMedia.ts` | Shared `isVideo` / `isImage` / image+video extension sets (extracted from route file) |
| `server/src/utils/lanShareZipJobs.ts` | In-memory zip job create/status/reuse/run/cleanup/download-finalize |
| `server/src/routes/localFiles.ts` | Wire `isImage`, register download + zip-job routes before `/:project` catch-alls |
| `server/tests/localFilesMedia.test.ts` | Unit tests for media helpers |
| `server/tests/lanShareZipJobs.test.ts` | Unit tests for zip job lifecycle |
| `client/src/http/localFiles.ts` | `isImage` on types; `downloadUrl`; zip-job client APIs |
| `client/src/pages/LanShareBrowsePage.tsx` | Action column, modals, zip poll UX, single-file buttons |

---

### Task 1: Media helpers (`isImage` / `isVideo`)

**Files:**
- Create: `server/src/utils/localFilesMedia.ts`
- Create: `server/tests/localFilesMedia.test.ts`
- Modify: `server/src/routes/localFiles.ts` — import helpers; add `isImage` on `DirEntry` and list/file JSON; remove local `isVideo` / duplicate VIDEO_EXT if moved

**Interfaces:**
- Produces:
  - `export function isVideo(filePath: string): boolean`
  - `export function isImage(filePath: string): boolean`
  - Image extensions at minimum: `.jpg`, `.jpeg`, `.png`, `.gif`, `.webp`, `.bmp`, `.svg`

- [ ] **Step 1: Write the failing test**

```ts
// server/tests/localFilesMedia.test.ts
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {isImage, isVideo} from "../src/utils/localFilesMedia.ts";

describe("localFilesMedia", () => {
	it("detects images by extension", () => {
		assert.equal(isImage("a.PNG"), true);
		assert.equal(isImage("/x/y/photo.webp"), true);
		assert.equal(isImage("a.mp4"), false);
	});
	it("detects videos by extension", () => {
		assert.equal(isVideo("a.mp4"), true);
		assert.equal(isVideo("a.jpg"), false);
	});
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test server/tests/localFilesMedia.test.ts`  
Expected: FAIL (module not found)

- [ ] **Step 3: Implement `localFilesMedia.ts`**

Move existing `VIDEO_EXT` / `isVideo` from `localFiles.ts` into this module; add `IMAGE_EXT` + `isImage` using `path.extname(...).toLowerCase()`.

- [ ] **Step 4: Wire into routes**

In `DirEntry` add `isImage: boolean`. In `listDirectory` / `listProjectFolders` / preferJson file payload set:

```ts
isVideo: st.isFile() && isVideo(name),
isImage: st.isFile() && isImage(name),
```

Project-root folder entries: `isImage: false`.

- [ ] **Step 5: Run tests**

Run: `npx tsx --test server/tests/localFilesMedia.test.ts`  
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add server/src/utils/localFilesMedia.ts server/tests/localFilesMedia.test.ts server/src/routes/localFiles.ts
git commit -m "feat(lan-share): add isImage helper and expose on listings"
```

---

### Task 2: Zip job store (unit-tested)

**Files:**
- Create: `server/src/utils/lanShareZipJobs.ts`
- Create: `server/tests/lanShareZipJobs.test.ts`

**Interfaces:**
- Produces:
```ts
export type ZipJobStatus = "pending" | "running" | "ready" | "error";

export interface ZipJobPublic {
  jobId: string;
  status: ZipJobStatus;
  progress: {filesDone: number; bytesWritten: number};
  error?: string;
  filename?: string;
}

export function createOrReuseZipJob(input: {
  projectRoute: string;
  relPath: string; // logical path under project, e.g. "videos/foo"
  absDir: string;
  ttlMs?: number; // default 30 * 60 * 1000
}): ZipJobPublic;

export function getZipJob(jobId: string): ZipJobPublic | null;

/** Stream path for ready jobs; throws with statusCode if not ready */
export function getZipJobFilePath(jobId: string): {absZipPath: string; filename: string};

/** Delete zip + remove job (call after download finishes/aborts) */
export function finalizeZipJobDownload(jobId: string): void;

/** Test helper / shutdown: clear all jobs and temp files */
export function resetZipJobsForTests(): void;

export function sweepExpiredZipJobs(now?: number): number;
```

- Consumes: `archiver`, `fs`, `os`, `path`, `crypto.randomUUID`

- [ ] **Step 1: Write failing lifecycle tests**

```ts
// server/tests/lanShareZipJobs.test.ts
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import {
	createOrReuseZipJob,
	getZipJob,
	getZipJobFilePath,
	finalizeZipJobDownload,
	resetZipJobsForTests,
	sweepExpiredZipJobs
} from "../src/utils/lanShareZipJobs.ts";

let mediaDir: string;

beforeEach(() => {
	resetZipJobsForTests();
	mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-job-media-"));
	fs.mkdirSync(path.join(mediaDir, "sub"));
	fs.writeFileSync(path.join(mediaDir, "sub", "a.txt"), "hello");
});

afterEach(() => {
	resetZipJobsForTests();
	fs.rmSync(mediaDir, {recursive: true, force: true});
});

describe("lanShareZipJobs", () => {
	it("packs directory then deletes zip on finalize", async () => {
		const job = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		assert.ok(job.jobId);
		// wait until ready (poll up to ~5s)
		let ready = null as ReturnType<typeof getZipJob>;
		for (let i = 0; i < 50; i++) {
			ready = getZipJob(job.jobId);
			if (ready?.status === "ready" || ready?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(ready?.status, "ready");
		const {absZipPath, filename} = getZipJobFilePath(job.jobId);
		assert.ok(fs.existsSync(absZipPath));
		assert.match(filename, /\.zip$/i);
		finalizeZipJobDownload(job.jobId);
		assert.equal(fs.existsSync(absZipPath), false);
		assert.equal(getZipJob(job.jobId), null);
	});

	it("reuses pending/running/ready job for same project+path", () => {
		const a = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		const b = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		assert.equal(a.jobId, b.jobId);
	});

	it("sweepExpiredZipJobs removes ready jobs past ttl", async () => {
		const job = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub"),
			ttlMs: 1
		});
		for (let i = 0; i < 50; i++) {
			const s = getZipJob(job.jobId);
			if (s?.status === "ready" || s?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		const {absZipPath} = getZipJobFilePath(job.jobId);
		await new Promise((r) => setTimeout(r, 5));
		const n = sweepExpiredZipJobs(Date.now() + 1000);
		assert.ok(n >= 1);
		assert.equal(fs.existsSync(absZipPath), false);
	});
});
```

- [ ] **Step 2: Run tests — expect FAIL**

Run: `npx tsx --test server/tests/lanShareZipJobs.test.ts`  
Expected: FAIL (module not found)

- [ ] **Step 3: Implement `lanShareZipJobs.ts`**

Behavior notes:

- Key reuse: `` `${projectRoute}\0${normalizeRelPath}` ``
- On create: status `pending` → kick async `runZip` → `running` → `archiver` directory into `path.join(os.tmpdir(), "lan-share-zip-" + jobId + ".zip")` with `zlib.level` ~6–9; update `filesDone` / `bytesWritten` from archiver progress events; on success `ready` + `filename` (e.g. basename of folder + `.zip`); on failure `error` and unlink partial.
- `getZipJobFilePath`: only if `ready` and file exists; else throw `Object.assign(new Error(...), {statusCode: 409|404})`.
- `finalizeZipJobDownload`: unlink zip, delete map entry.
- `sweepExpiredZipJobs`: drop jobs whose `readyAt`/`createdAt` + `ttlMs` exceeded; unlink files.
- Optionally start a single `setInterval` (e.g. 60s) calling `sweepExpiredZipJobs` when the module loads (guard with `if (process.env.NODE_ENV !== "test")` or let tests call sweep manually and never start interval in test — prefer **no auto interval in tests**; start interval from route plugin `onReady` in Task 3 instead).

- [ ] **Step 4: Run tests — expect PASS**

Run: `npx tsx --test server/tests/lanShareZipJobs.test.ts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/lanShareZipJobs.ts server/tests/lanShareZipJobs.test.ts
git commit -m "feat(lan-share): add in-memory folder zip job store"
```

---

### Task 3: HTTP routes — download + zip-jobs

**Files:**
- Modify: `server/src/routes/localFiles.ts`
- Optional test: `server/tests/lanShareZipRoutes.test.ts` only if easy with existing Fastify inject patterns; otherwise rely on Task 2 + manual smoke. Prefer a small inject test if the repo already boots Fastify in tests — if not, skip route inject and document manual check in Step 5.

**Interfaces:**
- Consumes: `createOrReuseZipJob`, `getZipJob`, `getZipJobFilePath`, `finalizeZipJobDownload`, `sweepExpiredZipJobs`, `resolveProjectLocation`, `getLocalFilesProjectByRoute`, `sendFile` (or stream zip separately)
- Produces routes (register **before** `/:project` catch-alls, same as `/meta/*`):

```
POST /localFiles/zip-jobs
  body: { project: string, path: string }
  → Result.ok(ZipJobPublic)

GET /localFiles/zip-jobs/:jobId
  → Result.ok(ZipJobPublic) | 404

GET /localFiles/zip-jobs/:jobId/file
  → application/zip attachment stream; on reply finish/close → finalizeZipJobDownload(jobId)

GET /localFiles/download/:project/*
  → resolve file (not dir); Content-Disposition: attachment; sendFile
```

- [ ] **Step 1: Register zip-job + download handlers**

Sketch for zip create:

```ts
fastify.post("/zip-jobs", async (request) => {
  const body = request.body as {project?: string; path?: string};
  const projectRoute = String(body.project || "");
  const relPath = normalizeRelPath(String(body.path || ""));
  const project = getLocalFilesProjectByRoute(projectRoute);
  if (!project) return Result.error(404, "项目不存在或未配置");
  const located = resolveProjectLocation(project, relPath);
  if ("kind" in located) return Result.error(400, "不能打包项目根，请选择具体文件夹");
  if (!fs.existsSync(located.absPath) || !fs.statSync(located.absPath).isDirectory()) {
    return Result.error(400, "路径不是目录");
  }
  return Result.ok(
    createOrReuseZipJob({
      projectRoute,
      relPath,
      absDir: located.absPath
    })
  );
});
```

Download file Disposition (match iconfont style):

```ts
reply.header(
  "Content-Disposition",
  `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(absPath))}`
);
```

Zip file route: set `Content-Type: application/zip`, attachment filename from job, `fs.createReadStream`, then:

```ts
reply.raw.on("close", () => finalizeZipJobDownload(jobId));
// also finalize on successful finish if close is not enough on all platforms
```

Start TTL sweep on plugin ready:

```ts
const timer = setInterval(() => sweepExpiredZipJobs(), 60_000);
fastify.addHook("onClose", async () => clearInterval(timer));
```

- [ ] **Step 2: Path escape check**

Ensure `resolveProjectPath` / existing store throws on `..` — reuse; add assert in zip-jobs handler that errors surface as 400/404 via `wrapError`.

- [ ] **Step 3: Manual smoke (or inject test)**

Run server, create a project folder with files, `POST /localFiles/zip-jobs`, poll GET status until `ready`, GET `/file` and confirm zip downloads and temp file gone.

- [ ] **Step 4: Commit**

```bash
git add server/src/routes/localFiles.ts
git commit -m "feat(lan-share): add download and zip-job HTTP routes"
```

---

### Task 4: Client HTTP API

**Files:**
- Modify: `client/src/http/localFiles.ts`

**Interfaces:**
- Produces:
```ts
export interface LocalFilesDirEntry {
  // existing fields...
  isVideo: boolean;
  isImage: boolean;
}

export type ZipJobPublic = {
  jobId: string;
  status: "pending" | "running" | "ready" | "error";
  progress: {filesDone: number; bytesWritten: number};
  error?: string;
  filename?: string;
};

export function downloadUrl(projectRoute: string, relPath: string): string;
export function createZipJob(project: string, path: string);
export function getZipJob(jobId: string);
export function zipJobFileUrl(jobId: string): string;
```

- [ ] **Step 1: Extend types and helpers**

```ts
export function downloadUrl(projectRoute: string, relPath: string): string {
	const parts = relPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
	return `${BASE}/download/${encodeURIComponent(projectRoute)}/${parts}`;
}

export function createZipJob(project: string, path: string) {
	return defaultInstance.post<ZipJobPublic>(BASE + "/zip-jobs", {project, path});
}

export function getZipJob(jobId: string) {
	return defaultInstance.get<ZipJobPublic>(BASE + `/zip-jobs/${encodeURIComponent(jobId)}`);
}

export function zipJobFileUrl(jobId: string): string {
	return `${BASE}/zip-jobs/${encodeURIComponent(jobId)}/file`;
}
```

Export on default object too.

- [ ] **Step 2: Commit**

```bash
git add client/src/http/localFiles.ts
git commit -m "feat(lan-share): client helpers for download and zip jobs"
```

---

### Task 5: Browse page UI — actions, modals, zip poll

**Files:**
- Modify: `client/src/pages/LanShareBrowsePage.tsx`

**Interfaces:**
- Consumes: `downloadUrl`, `fileUrl`, `playbackUrl`, `createZipJob`, `getZipJob`, `zipJobFileUrl`, entry `isImage` / `isVideo`

- [ ] **Step 1: State reshape**

- Keep `playing: string | null` but only for Modal visibility (not top player).
- Add `previewImage: string | null` (rel path).
- Add `zipLoadingPath: string | null` (which row is packing).
- Remove auto `setPlaying` when `data.type === "file" && data.isVideo`.

- [ ] **Step 2: `openEntry` only navigates directories**

```ts
const openEntry = (row: LocalFilesDirEntry) => {
	if (row.type === "dir") {
		navigate(sharePagePath(project, joinPath(relPath, row.name)));
	}
};
```

- [ ] **Step 3: Action helpers**

```ts
const startDownloadFile = (rel: string) => {
	window.location.href = downloadUrl(project, rel);
};

const startFolderZip = async (rel: string) => {
	setZipLoadingPath(rel);
	try {
		const res = await createZipJob(project, rel);
		if (res.code !== 200 || !res.result?.jobId) {
			message.error(res.message || "创建打包任务失败");
			return;
		}
		const jobId = res.result.jobId;
		for (;;) {
			await new Promise((r) => setTimeout(r, 800));
			const st = await getZipJob(jobId);
			if (st.code !== 200 || !st.result) {
				message.error(st.message || "查询打包状态失败");
				return;
			}
			if (st.result.status === "ready") {
				window.location.href = zipJobFileUrl(jobId);
				return;
			}
			if (st.result.status === "error") {
				message.error(st.result.error || "打包失败");
				return;
			}
		}
	} catch (e) {
		message.error(e instanceof Error ? e.message : "打包失败");
	} finally {
		setZipLoadingPath(null);
	}
};
```

- [ ] **Step 4: Action column + row click**

- `onRow`: only set `cursor: pointer` + `onClick` for `row.type === "dir"`; files no row handler (or no-op).
- New column `操作` with `Space` of `Button`s; each `onClick={(e) => { e.stopPropagation(); ... }}`.
- Video: Play → `setPreviewImage(null); setPlaying(path)`; Download → `startDownloadFile`.
- Image: View → `setPlaying(null); setPreviewImage(path)`; Download → `startDownloadFile`.
- Other file / dir: Download → file vs `startFolderZip(joinPath(relPath, name))`.
- Dir download button loading when `zipLoadingPath === path`.

- [ ] **Step 5: Modals**

Replace top `{playing ? <PlyrPlayer.../> : null}` with:

```tsx
<Modal
	open={Boolean(playing)}
	title={playing || "播放"}
	footer={null}
	width={960}
	destroyOnHidden
	onCancel={() => setPlaying(null)}
>
	{playing ? (
		<PlyrPlayer
			key={playing}
			src={playbackUrl(project, playing)}
			autoPlay
			projectId={project}
			relPath={playing}
		/>
	) : null}
</Modal>
```

Image preview: Ant Design `Image` with controlled preview, or Modal + `<img src={fileUrl(...)} style={{maxWidth:"100%"}} />`.

- [ ] **Step 6: Single-file deep link panel**

Replace auto-play / single “打开/下载” with the same button set based on `isVideo` / `isImage` (extend `singleFile` state to include `isImage` from API).

- [ ] **Step 7: Manual UI verification**

1. Open `/share/{route}` — click file row: nothing; click folder row: enter.  
2. Video Play opens modal; Download saves attachment.  
3. Image View lightbox; Download saves.  
4. Folder Download shows packing then downloads zip; server temp zip removed.  
5. Direct `/share/{route}/alias/file.mp4` shows buttons, does not autoplay.

- [ ] **Step 8: Commit**

```bash
git add client/src/pages/LanShareBrowsePage.tsx
git commit -m "feat(lan-share): button actions, media modals, folder zip download"
```

---

### Task 6: Final verification

- [ ] **Step 1: Run full server tests**

Run: `npm test`  
Expected: all pass (including new media + zip job tests)

- [ ] **Step 2: Spec coverage checklist**

Confirm against spec success criteria:

1. File rows never auto play/download — Task 5  
2. Video modal + image lightbox + Download — Task 5  
3. Folder navigate + async zip + delete — Tasks 2–5  
4. Deep link buttons only — Task 5  
5. `isImage` on API — Task 1  
6. Dedicated download route — Task 3–4  

- [ ] **Step 3: Commit any leftover fixes** (only if needed)

```bash
git add -A
git status   # ensure no unrelated json-editor files unless intentionally included
git commit -m "test(lan-share): finalize list-actions verification fixes"
```

---

## Spec coverage (self-review)

| Spec requirement | Task |
|------------------|------|
| Action buttons by type | Task 5 |
| Folder row still navigates | Task 5 |
| Video modal / remove inline player | Task 5 |
| Image lightbox | Task 5 |
| Deep link no auto play/download | Task 5 |
| `GET .../download/:project/*` | Tasks 3–4 |
| Zip job POST/GET/file + delete after transfer | Tasks 2–3 |
| TTL cleanup 30 min | Task 2–3 |
| Reuse job same path | Task 2 |
| `isImage` on listing | Task 1 |
| Path within project roots | Task 3 |
| Tests for helpers + zip lifecycle | Tasks 1–2, 6 |
| Non-goals excluded | — |

## Placeholder / consistency check

- Job field names: `jobId`, `filesDone`, `bytesWritten`, `filename` — consistent across Tasks 2–5.
- Routes all under `/localFiles` prefix already registered in `server/src/index.ts`.
- No `?download=1` overload.
