### Task 6: 娴忚椤靛皝闈€佽繘搴︺€佹渶杩戞挱鏀?

**Files:**
- Modify: `client/src/pages/LanShareBrowsePage.tsx`
- Modify: `server/src/routes/localFiles.ts`锛堣嫢 Task 3 鏈仛 route 鍒悕瑙ｆ瀽锛屾澶勮ˉ榻愶級

- [ ] **Step 1: 璺敱鎺ュ彈 projectId 鎴?project route**

鍦?meta 璺敱鍏ュ彛锛?
```typescript
function getProjectOrThrow(idOrRoute: string) {
  const p =
    getLocalFilesProjectById(idOrRoute) ||
    getLocalFilesProjectByRoute(idOrRoute);
  if (!p) throw Object.assign(new Error("椤圭洰涓嶅瓨鍦?), {statusCode: 404});
  return p;
}
// assertProjectFile 鍐呯敤 getProjectOrThrow锛屽啓鍏?DB 鏃剁敤 project.id锛堢ǔ瀹?id锛屼笉鏄?route锛?
```

**閲嶈锛?* SQLite `project_id` 瀛?**椤圭洰 UUID**锛坄project.id`锛夛紝璇锋眰閲屽彲浼?route锛況esolve 鍚庡啓鎴?`project.id`銆?

- [ ] **Step 2: 鍒楄〃鍔犺浇鍚?batch**

鍦?`load` 鎴愬姛鎷垮埌 `entries` 鍚庯細
```typescript
const filePaths = entries
  .filter((e) => e.type === "file")
  .map((e) => joinPath(relPath, e.name));
if (filePaths.length && project) {
  const metaRes = await localFiles.batchMediaMeta(project, filePaths);
  // 寤烘垚 Map<path, MediaMeta>锛岃〃鏍煎垪澧炲姞灏侀潰涓庤繘搴?
}
```

琛ㄦ牸銆屽悕绉般€嶅垪鍓嶅鍔?64px 灏侀潰锛涙枃浠惰鏄剧ず灏忚繘搴︼紙濡?`12:34` 鎴栫櫨鍒嗘瘮锛夈€?

- [ ] **Step 3: 椤圭洰鏍瑰鍔犮€屾渶杩戞挱鏀俱€?*

褰?`!relPath`锛堟垨浠呴」鐩牴鏂囦欢澶瑰垪琛ㄩ〉锛夋椂锛?
```typescript
const recent = await localFiles.listRecentMedia(project, 12);
```
灞曠ず鍙偣鍑绘潯鐩?鈫?`navigate(sharePagePath(project, item.lastPath))`銆?

- [ ] **Step 4: Plyr 浼犲叆 `projectId={project}`锛坮oute锛変笌 `relPath={playing}`**

- [ ] **Step 5: 鎵嬫祴**  
鍒楄〃鏈夊皝闈?杩涘害锛涙渶杩戞挱鏀惧彲鐐癸紱鏀硅棰戞枃浠跺悕鍚庡啀鎵撳紑浠嶇画鎾紙闇€閲嶆柊鎵撳紑浠ヨЕ鍙?MD5 resolve锛夈€?

- [ ] **Step 6: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

---
