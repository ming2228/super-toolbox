### Task 2: mediaMetaStore锛圫QLite锛?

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
  - `export function closeMediaMetaDb(): void`锛堟祴璇曠敤锛?

- [ ] **Step 1: 鍐欏け璐ユ祴璇?*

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

- [ ] **Step 2: 璺戞祴璇曠‘璁ゅけ璐?*

Run: `node --import tsx --test server/tests/mediaMetaStore.test.ts`  
Expected: FAIL

- [ ] **Step 3: 瀹炵幇 mediaMetaStore**

Create `server/src/utils/mediaMetaStore.ts` 瑕佺偣锛?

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

// getDb(): 纭繚鐩綍瀛樺湪锛涙墦寮€ media-meta.db锛汸RAGMA journal_mode=WAL锛?
// CREATE TABLE media_item (鈥?PRIMARY KEY (project_id, content_md5)) + 涓や釜 INDEX锛堣 spec锛?

// resolveMediaItem:
// 1) SELECT by project_id + last_path锛涜嫢 size/mtime 涓€鑷?鈫?杩斿洖锛堝彲鎶?has_cover 涓庣鐩樻枃浠跺瓨鍦ㄦ€у榻愶級
// 2) 鍚﹀垯 md5File(absPath)锛汭NSERT ON CONFLICT(project_id, content_md5) DO UPDATE SET last_path,size,mtime_ms,updated_at
// 3) 杩斿洖琛?

// updateProgress: UPSERT position/duration/position_updated_at/last_path
// markHasCover: UPDATE has_cover=1
// batchByPaths: WHERE project_id=? AND last_path IN (鈥?
// listRecent: WHERE project_id=? AND position_updated_at IS NOT NULL ORDER BY position_updated_at DESC LIMIT ?
// closeMediaMetaDb: db.close(); db=null
```

琛屾槧灏勬敞鎰忥細SQLite `has_cover` 0/1 鈫?boolean锛涙椂闂寸敤 `new Date().toISOString()`銆?

- [ ] **Step 4: 璺戞祴璇曠‘璁ら€氳繃**

Run: `node --import tsx --test server/tests/mediaMetaStore.test.ts`  
Expected: PASS

- [ ] **Step 5: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

```bash
git add server/src/utils/mediaMetaStore.ts server/tests/mediaMetaStore.test.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): add SQLite media meta store keyed by content MD5

EOF
)"
```

---
