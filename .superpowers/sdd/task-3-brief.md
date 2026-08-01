### Task 3: `/localFiles/meta/*` 璺敱

**Files:**
- Modify: `server/src/routes/localFiles.ts`

**Interfaces:**
- Consumes: `getLocalFilesProjectById`, `resolveProjectLocation`, `mediaMetaStore.*`, `getCoverAbsPath`
- Produces HTTP:
  - `POST /meta/resolve` `{ projectId, path }` 鈫?MediaItem + `coverUrl?`
  - `POST /meta/progress` `{ projectId, contentMd5, path, position, duration? }`
  - `POST /meta/cover` multipart fields `projectId`, `contentMd5` + file
  - `GET /meta/cover/:contentMd5.jpg` 鎴?`/:contentMd5` 鈫?image stream
  - `POST /meta/batch` `{ projectId, paths: string[] }`
  - `GET /meta/recent?projectId=&limit=`

杈呭姪锛?

```typescript
function coverUrlFor(md5: string, hasCover: boolean): string | undefined {
  return hasCover ? `/localFiles/meta/cover/${md5}` : undefined;
}

function assertProjectFile(projectId: string, relPath: string) {
  const project = getLocalFilesProjectById(projectId);
  if (!project) throw Object.assign(new Error("椤圭洰涓嶅瓨鍦?), {statusCode: 404});
  const located = resolveProjectLocation(project, relPath);
  if ("kind" in located) throw Object.assign(new Error("璺緞涓嶈兘涓虹┖"), {statusCode: 400});
  const st = fs.statSync(located.absPath);
  if (!st.isFile()) throw Object.assign(new Error("涓嶆槸鏂囦欢"), {statusCode: 400});
  return {project, located, st};
}
```

- [ ] **Step 1: 鍦?`localFilesRoutes` 涓簬 `/:project` 閫氶厤璺敱涔嬪墠娉ㄥ唽鎵€鏈?`/meta/*` 璺敱**

`resolve` 绀轰緥閫昏緫锛?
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

`progress`锛氬厛 `assertProjectFile`锛屽啀鏍￠獙 body.contentMd5 涓?resolve 缁撴灉涓€鑷达紙鎴栧厑璁稿鎴风宸叉寔鏈夌殑 md5锛屼絾浠嶆牎楠屾枃浠跺瓨鍦級锛岀劧鍚?`updateProgress`銆?

`cover`锛氫娇鐢ㄥ凡鏈?multipart锛涢檺鍒?mimetype `image/jpeg`锛涘啓鍏?`getCoverAbsPath`锛沗markHasCover`銆?

`GET /meta/cover/:contentMd5`锛氳嫢鏂囦欢涓嶅瓨鍦?404锛涘惁鍒?`reply.type("image/jpeg").send(fs.createReadStream(...))`銆?

`batch`锛氳鑼冨寲 paths 鍚?`batchByPaths`锛屾瘡椤归檮 `coverUrl`銆?

`recent`锛歚listRecent(projectId, Math.min(Number(limit)||20, 100))`銆?

- [ ] **Step 2: 鎵嬪姩鍐掔儫锛堟垨涓存椂鑴氭湰锛?*

Run server锛屽宸叉湁椤圭洰鏌?mp4锛?
```bash
curl -s -X POST http://localhost:3000/localFiles/meta/resolve -H "Content-Type: application/json" -d "{\"projectId\":\"<id>\",\"path\":\"<alias>/file.mp4\"}"
```
Expected: `code:200`锛屽惈 `contentMd5`銆乣position`銆?

- [ ] **Step 3: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

```bash
git add server/src/routes/localFiles.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): expose media meta and cover HTTP APIs

EOF
)"
```

---
