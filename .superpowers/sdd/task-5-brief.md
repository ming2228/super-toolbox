### Task 5: PlyrPlayer 缁挱 / 杩涘害 / 鎴抚

**Files:**
- Modify: `client/src/components/PlyrPlayer.tsx`

**Interfaces:**
- Consumes: `resolveMediaMeta`, `saveMediaProgress`, `uploadMediaCover`
- Props 鎵╁睍锛?
```typescript
type PlyrPlayerProps = {
  src: string;
  autoPlay?: boolean;
  projectId?: string;
  relPath?: string; // alias/rel...
};
```

- [ ] **Step 1: 鍦ㄥ垱寤?video / Plyr 鍚庡鍔?meta 閫昏緫**

浼唬鐮侊紙鍐欏叆 effect 鍐咃紝渚濊禆 `[autoPlay, src, projectId, relPath]`锛夛細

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
    // 鑻ュ凡 ready 涔熷彲绔嬪嵆 applyResume
    if (!coverUploaded) {
      player?.on("playing", () => {
        window.setTimeout(() => void tryCaptureCover(video), 400);
      });
    }
  });
}

// Plyr timeupdate / pause锛?
player.on("timeupdate", () => {
  const now = Date.now();
  if (now - lastSent < 5000) return;
  lastSent = now;
  report(player.currentTime, player.duration || null);
});
player.on("pause", () => report(player.currentTime, player.duration || null));

// cleanup: report once; remove listeners
```

- [ ] **Step 2: LanShareBrowsePage 浼犲叆 props**

```tsx
<PlyrPlayer
  key={playing}
  src={fileUrl(project, playing)}
  autoPlay
  projectId={/* 闇€瑕佺敤 route 鍙嶆煡 id锛氳 Task 6 */}
  relPath={playing}
/>
```

鑻ユ祻瑙堥〉鐩墠鍙湁 `project` route 瀛楃涓诧細鍦?Task 6 鍔犺浇椤圭洰鍒楄〃鎴?`resolve` 鏀逛负鍚屾椂鎺ュ彈 `projectRoute`锛堣涓嬶級銆?

**API 寰皟锛堟帹鑽愶紝鍑忓皯鍓嶇鏌?id锛夛細** `resolve` / `progress` / `batch` / `recent` / `cover` 鐨?`projectId` 鏀逛负涔熸帴鍙?**椤圭洰 route**锛堜笌娴忚 URL 涓€鑷达級銆傚湪璺敱灞傦細`const project = getLocalFilesProjectById(id) || getLocalFilesProjectByRoute(id)`銆傝鍒掓寜姝ゅ疄鐜帮紝娴忚椤电户缁敤 route 瀛楃涓插嵆鍙€?

- [ ] **Step 3: 娴忚鍣ㄦ墜娴?*  
鎵撳紑鏌愯棰?鈫?鎷栧埌涓棿 鈫?鍒锋柊 鈫?搴斾粠涓棿缁挱锛涘垪琛ㄥ簲閫愭笎鍑虹幇灏侀潰銆?

- [ ] **Step 4: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

---
