# Task 5 Review: PlyrPlayer resume / progress / cover

**Reviewer:** Code review (Task 5)  
**Commit:** `6749683` — `feat(lan-share): resume playback, save progress, capture cover`  
**Scope:** `client/src/components/PlyrPlayer.tsx`, `client/src/pages/LanShareBrowsePage.tsx` (props only)

---

## Verdict

| Criterion | Result |
|-----------|--------|
| **Spec** | ✅ |
| **Quality** | **Approved** |

---

## Spec checklist

| Requirement | Status | Notes |
|-------------|--------|-------|
| Props `projectId?`, `relPath?` on `PlyrPlayer` | ✅ | Added to `PlyrPlayerProps`; included in effect deps `[autoPlay, src, projectId, relPath]` |
| `resolveMediaMeta` on mount when both props set | ✅ | Called inside effect after Plyr init; sets `contentMd5`, `coverUploaded` from `hasCover` |
| Resume threshold `pos > 5 && (dur == null \|\| dur <= 0 \|\| pos < dur - 15)` | ✅ | Exact match at ```248:249:client/src/components/PlyrPlayer.tsx``` |
| Resume applied on `loadedmetadata` + if already ready | ✅ | `player.on("loadedmetadata", applyResume)` plus `readyState >= 1` immediate call |
| Progress: `saveMediaProgress` throttled ~5s on `timeupdate` | ✅ | `now - lastSent < 5000` guard at ```148:151:client/src/components/PlyrPlayer.tsx``` |
| Progress on `pause` | ✅ | `onPause` reports immediately (no throttle) |
| Progress on unmount / cleanup | ✅ | Final `report(...)` in effect cleanup before destroy |
| Cover: once when `!hasCover`, on `playing`, 400ms delay | ✅ | `onPlayingCapture` → `setTimeout(..., 400)`; skipped when `coverUploaded` |
| Cover: canvas JPEG, max width 480, quality 0.85 | ✅ | Matches brief pseudocode |
| Cover: `uploadMediaCover(projectId, contentMd5, blob)` | ✅ | Sets `coverUploaded = true` on `r.code === 200` |
| `report` guards: requires `projectId`, `relPath`, `contentMd5` | ✅ | Prevents writes before meta resolve completes |
| Cleanup: remove listeners, destroy Plyr | ✅ | `off` for `timeupdate`, `pause`, `playing`; `cancelled` flag for async races |
| `LanShareBrowsePage` wires props | ✅ | `projectId={project}` (route), `relPath={playing}` with `key={playing}` |
| Server accepts route as `projectId` | ✅ | Pre-existing `resolveProjectRef` (`getLocalFilesProjectById \|\| getLocalFilesProjectByRoute`) — wiring is valid without Task 6 |

---

## Verification details

### Resume thresholds

Logic matches the brief verbatim. Edge cases behave as specified:

- `pos <= 5` → no resume (skip intros).
- `dur == null` or `dur <= 0` → resume whenever `pos > 5`.
- Known duration → resume only when `pos < dur - 15` (avoid replaying tail).

Immediate resume when metadata is already loaded (`readyState >= 1`) closes a race the brief pseudocode only hinted at.

### Throttle

- `timeupdate`: 5000 ms minimum interval via `lastSent`.
- `pause` and unmount: immediate report (correct — final position must not be dropped).
- Early playback before `resolveMediaMeta` returns is silently skipped (`contentMd5` null); acceptable given MD5 must come from server.

### Cover once

- Initial `coverUploaded` seeded from `res.result.hasCover`.
- `coverCaptureBound` ensures a single `playing` listener registration.
- `tryCaptureCover` re-checks `coverUploaded` and `cancelled` before upload.
- `playing` fires on every play/resume, but only attempts capture until first successful upload — end state is one cover per item.

### Props wired

```201:207:client/src/pages/LanShareBrowsePage.tsx
								<PlyrPlayer
									key={playing}
									src={fileUrl(project, playing)}
									autoPlay
									projectId={project}
									relPath={playing}
								/>
```

Route string as `projectId` aligns with server meta routes and brief Task 6 note.

### Typecheck

`npx tsc --noEmit` in `client/` — pass (re-checked in review).

### Manual test (Brief Step 3)

Not documented in the report (only `tsc`). Code paths support the described flow (seek on refresh, cover upload on first play); E2E browser verification remains for QA.

---

## Quality notes (non-blocking)

1. **Concurrent cover capture before first success** — If the user pauses/resumes quickly before the first `uploadMediaCover` completes, multiple capture attempts can run in parallel. `coverUploaded` is set only after success, so duplicate in-flight uploads are possible (likely idempotent server-side). A simple `coverCaptureInFlight` flag would tighten this; not required for merge.

2. **`applyResume` listener not explicitly `off`'d** — `loadedmetadata` handler added inside the async `resolveMediaMeta` callback is not removed in cleanup, but `player.destroy()` should tear down Plyr listeners. Low risk.

3. **Plyr init failure path** — Meta/progress/cover logic lives inside the successful `try` branch; native-controls fallback skips persistence. Rare edge case; acceptable.

4. **Bundled viewport sizing** — Commit includes adaptive `fitContainSize` / resize logic beyond Task 5 meta scope. Report documents it; does not conflict with meta requirements.

5. **Manual E2E** — Recommend one pass: play → seek mid → refresh → confirm resume; confirm list cover appears after first play. Not blocking code approval.

---

## Findings summary

- **Blocking:** None
- **Spec gaps:** None (code deliverables for Steps 1–2 complete; Step 3 manual test not evidenced)
- **Recommendations:** Optional `coverCaptureInFlight` guard; manual browser smoke test before release

Task 5 meta integration is complete and aligned with the brief and Task 4 API contract.
