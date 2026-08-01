### Task 4: 鍓嶇 API 灏佽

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
  - `mediaCoverUrl(contentMd5)` 鈫?`apiUrl(/localFiles/meta/cover/${md5})`

- [ ] **Step 1: 鍦?`localFiles.ts` 澧炲姞绫诲瀷涓庢柟娉?*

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

鎶婃柊鏂规硶鎸傚埌 `export default { ... }`銆?

娉ㄦ剰锛歚defaultInstance` 瀵?FormData 涓嶈寮鸿璁?`Content-Type: application/json`锛堣嫢 axios 瀹炰緥鏈夐粯璁?header锛屼笂浼犳椂鍒犻櫎 Content-Type 璁╂祻瑙堝櫒琛?boundary锛夈€?

- [ ] **Step 2: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

---
