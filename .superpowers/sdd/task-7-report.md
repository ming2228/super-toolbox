# Task 7 Report — Regression & Wrap-up

## npm test
**PASS** — 78/78 (includes `md5File`, `mediaMetaStore`).

## .gitignore
`server/data/` ignores `media-meta.db` and `covers/` (verified via `git check-ignore`).

## Spec checklist
| Item | Status |
|------|--------|
| SQLite + cover files | ✓ |
| MD5 key (project-scoped) | ✓ |
| resolve / progress / cover / batch / recent APIs | ✓ |
| Resume + throttled progress | ✓ |
| First-play frame capture | ✓ |
| List covers/progress + recent sort | ✓ |

## Commit
`docs(lan-share): add playback-meta spec/plan and LAN copy helpers` — spec, plan, `vite host:true`, copy popover, `GET /fs/lan`, `listLanIpv4Addresses`. `.superpowers/sdd` not committed.

## Branch
`feature/lan-share-playback-meta` — feature complete, tests green.

## Final review fixes

Addressed Important findings from `final-review.md`:

1. **CoverThumb onError** — broken cover images fall back to `FileOutlined` placeholder.
2. **Cover capture re-fire** — `coverCaptureInFlight` + unbind `playing` after first attempt in `PlyrPlayer`.
3. **batch/recent cover sync** — `batchByPaths` / `listRecent` call `syncHasCoverWithDisk`.
4. **progress path cost** — `lookupMediaItemByPathCache`; progress skips `md5File` when path+size+mtime hit and MD5 matches.
5. **Path-boundary** — no new test; covered by existing `localFilesStore.test.ts` (`movies/../outside.txt` → throw). Meta routes use `assertProjectFile` → `resolveProjectLocation`.

### npm test (after fixes)
**PASS** — 80/80 (added path-cache + hasCover sync tests in `mediaMetaStore.test.ts`).

### Commit
`fix(lan-share): address playback-meta review findings (cover errors, sync, progress cache)`
