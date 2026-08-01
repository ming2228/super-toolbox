# Final Code Review: LAN-share playback meta

**Range:** `0f6ec242` (merge-base master) → `6466082a`  
**Package:** `.superpowers/sdd/final-review-package.diff`  
**Spec:** `docs/superpowers/specs/2026-08-01-lan-share-playback-meta-design.md`  
**Plan:** `docs/superpowers/plans/2026-08-01-lan-share-playback-meta.md`  
**Deferred notes:** `.superpowers/sdd/minor-backlog.md`  
**Reviewer:** Senior Code Review (read-only)  
**Date:** 2026-08-01  

**Verification:** `npm test` — 78/78 pass (includes `md5File` + `mediaMetaStore` rename/progress tests).

---

### Strengths

- **Plan/spec alignment is strong.** Tasks 1–6 land in the expected files: `fileContentHash`, `mediaMetaStore` (composite PK + WAL + indexes), `/localFiles/meta/*` before catch-alls, client API helpers, Plyr resume/throttle/capture, browse thumbs + recent.
- **Correct project identity model.** HTTP accepts id or route via `resolveProjectRef`; SQLite always stores `project.id` — matches the Task 6 “important” note.
- **Path safety reused correctly.** `assertProjectFile` → `resolveProjectLocation` → `resolveProjectPath` (rejects `..` / absolute escapes) for resolve/progress; cover GET sanitizes with `path.basename` + hex regex.
- **MD5 rename story works and is tested.** Path cache on `(project_id, last_path)` + size/mtime skip; rename rehashes and preserves progress (`mediaMetaStore.test.ts`).
- **Progress API is careful.** Validates finite `position ≥ 0`, re-resolves file, rejects MD5 mismatch with 409; cover upload enforces JPEG + 2MB limit.
- **Frontend FormData is safe.** Existing `defaultInstance` strips `Content-Type` for `FormData` (same pattern as iconfont/COS).
- **Playback degrades gracefully.** Resolve/progress failures do not block Plyr; `cancelled` guards async resolve/cover after unmount.
- **LAN helpers are a sensible companion.** `/fs/lan`, config copy popover, `vite` `host: true` support the multi-device goal of the feature.
- **Runtime data ignored.** `server/data/` already in `.gitignore`; no sidecar junk in media dirs.

---

### Issues

#### Critical (Must Fix)

*None.* No data-loss, auth bypass, or broken core path found that should block merge for this LAN-local tool.

#### Important (Should Fix)

1. **Cover `<img>` has no failure fallback (spec §5.2)**  
   - File: `client/src/pages/LanShareBrowsePage.tsx` (`CoverThumb`)  
   - Issue: When `hasCover` is true but the JPEG is missing/broken, the UI shows a broken image instead of the placeholder. Spec: “失败则占位图标”.  
   - Why: Stale `has_cover` vs disk (also noted in backlog for batch/recent) makes this user-visible.  
   - Fix: `onError` → swap to placeholder state (local React state or hide img).

2. **Spec §7 path-boundary tests missing**  
   - File: tests (absent); routes rely on `assertProjectFile` in `server/src/routes/localFiles.ts`  
   - Issue: Spec requires “路径越界：`resolve` / `progress` 拒绝项目外路径”. Behavior appears implemented via `resolveProjectPath`, but there is no automated coverage.  
   - Why: Regression risk if meta routes later bypass `assertProjectFile`.  
   - Fix: Add a focused route or store-level test that `../../../` (or equivalent) yields 403/error for `/meta/resolve` and `/meta/progress`.

3. **`/meta/progress` full `resolveMediaItem` on every save**  
   - File: `server/src/routes/localFiles.ts` (~348–386)  
   - Issue: Each throttled progress write re-runs resolve (path cache hit is cheap; cache miss re-MD5s the whole file).  
   - Why: Large LAN videos + flaky size/mtime equality could turn a 5s heartbeat into multi-second disk hashing and stall the Fastify thread around I/O.  
   - Fix: After `assertProjectFile`, verify existing row by `(project.id, contentMd5)` (+ optional size/mtime), or only call `resolveMediaItem` on mismatch; keep 409 when client MD5 is wrong.

4. **Cover capture re-fires on every `playing` until success**  
   - File: `client/src/components/PlyrPlayer.tsx` (`onPlayingCapture` / `playing` listener)  
   - Issue: Pause/play (or buffering restarts) can queue multiple canvas→upload attempts before `coverUploaded` flips. Already flagged in backlog (Task5); still Important for LAN bandwidth and server writes.  
   - Fix: Set an in-flight / attempted flag before upload; unbind `playing` after first attempt or only capture once.

5. **`batch` / `recent` do not sync `has_cover` with disk**  
   - File: `server/src/utils/mediaMetaStore.ts` (`batchByPaths`, `listRecent`); routes map `withCoverUrl` from DB flag only  
   - Issue: `resolveMediaItem` calls `syncHasCoverWithDisk`; list paths do not. Stale true → broken thumbs; stale false → missing thumbs despite file on disk. Deferred in `minor-backlog.md` (Task3) — still should-fix before calling the feature “done” for list UX.  
   - Fix: Reuse `syncHasCoverWithDisk` (or a read-only exists check) in batch/recent mappers.

#### Minor (Nice to Have)

1. **No `beforeunload` progress flush**  
   - File: `client/src/components/PlyrPlayer.tsx`  
   - Spec §5.1 lists `beforeunload`; implementation flushes on pause + unmount only. Tab close can lose up to ~5s.  
   - Fix: `window.addEventListener("beforeunload", …)` + `navigator.sendBeacon` or sync-ish last `saveMediaProgress` (best-effort).

2. **Cover frame not seeked past likely-black start**  
   - File: `client/src/components/PlyrPlayer.tsx` (`tryCaptureCover`)  
   - Spec suggests seek to `min(1, duration*0.05)`; code captures current frame ~400ms after `playing`. Often OK with autoplay; intros may still be black. Spec wording is “可” (optional).

3. **`applyResume` `loadedmetadata` listener not explicitly removed**  
   - File: `client/src/components/PlyrPlayer.tsx`  
   - Mitigated by `player.destroy()` on cleanup; backlog Task5. Prefer `player.off` for symmetry with timeupdate/pause.

4. **Browse `batch` includes all files, not only videos**  
   - File: `client/src/pages/LanShareBrowsePage.tsx`  
   - Harmless extra paths; backlog Task6. Filter `isVideo` to shrink payloads.

5. **Silent meta failures on browse load**  
   - File: `client/src/pages/LanShareBrowsePage.tsx`  
   - Failed batch/recent leave empty meta with no toast; backlog Task6. Acceptable for MVP; optional `message.warning`.

6. **Plyr init failure skips meta entirely**  
   - File: `client/src/components/PlyrPlayer.tsx`  
   - Native-controls fallback path never resolves/reports/covers. Rare; consider wiring meta against the raw `<video>` in the catch branch.

7. **`updateProgress` can INSERT incomplete rows**  
   - File: `server/src/utils/mediaMetaStore.ts`  
   - Routes currently resolve-before-progress; store still allows size/mtime `0` inserts if called alone. Backlog Task2 — keep route guard or switch to UPDATE-only.

8. **Plan checkboxes left unchecked**  
   - File: `docs/superpowers/plans/2026-08-01-lan-share-playback-meta.md`  
   - Cosmetic docs drift vs completed work.

---

### Spec / plan coverage checklist

| Requirement | Status |
|-------------|--------|
| SQLite `media_item` PK `(project_id, content_md5)` + indexes | Done |
| Covers on disk `covers/{md5}.jpg`, not media dir / JSON BLOB | Done |
| resolve / progress / cover / batch / recent APIs | Done |
| Path validation via project location | Done (untested) |
| Resume thresholds `>5` and `< duration-15` | Done |
| Throttled progress ~5s + pause/unmount | Done (`beforeunload` missing) |
| First-play cover capture JPEG upload | Done (no black-frame seek) |
| Browse thumbs + progress + recent | Done |
| MD5 rename stability + unit test | Done |
| Path-boundary tests (spec §7) | **Missing** |
| Cover img error → placeholder (spec §5.2) | **Missing** |
| LAN copy-link + vite `host: true` | Done (extra vs core meta spec; fine) |

---

### Recommendations

- Fix Important #1 (img `onError`) and #2 (path tests) in a small follow-up commit before or immediately after merge; they are low-risk and close the remaining hard spec gaps.
- Treat backlog items (stale `has_cover`, concurrent cover upload, progress re-resolve) as the next hardening slice — especially #3/#4/#5 above for large libraries.
- Optional: document that MVP progress flush is pause/unmount-only (not `beforeunload`) so future agents do not re-litigate it.

---

### Assessment

**Ready to merge?** Ready with fixes  

**Reasoning:** Core architecture matches the confirmed design, APIs and UI are wired end-to-end, and server tests pass including the rename/MD5 continuity case. No Critical defects. Remaining Important gaps are mostly spec polish and hardening (cover fallback, path tests, progress/cover edge cases) — several already acknowledged in `minor-backlog.md`. Merge is acceptable after addressing cover `onError` + path-boundary tests, or merge now only if those two are explicitly accepted into the backlog with the rest.
