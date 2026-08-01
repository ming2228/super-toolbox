# Task 1 Report: Install better-sqlite3 + file MD5 helper

## Status: DONE_WITH_CONCERNS

## Summary

Installed `better-sqlite3` and `@types/better-sqlite3`, implemented streaming `md5File` helper, and added TDD test coverage per task brief.

## Steps Completed

| Step | Action | Result |
|------|--------|--------|
| 1 | `npm install better-sqlite3` + `npm install -D @types/better-sqlite3` | Added to `package.json` |
| 2 | Created `server/tests/fileContentHash.test.ts` | Verbatim from brief |
| 3 | Ran test before implementation | FAIL — `ERR_MODULE_NOT_FOUND` for `fileContentHash.js` |
| 4 | Created `server/src/utils/fileContentHash.ts` | Verbatim from brief |
| 5 | Ran focused + full test suite | PASS — 1/1 focused, 77/77 full suite |
| 6 | Committed Task 1 files only | `a2c2682` |

## Commit

- **SHA:** `a2c2682`
- **Subject:** `feat(lan-share): add file MD5 helper and better-sqlite3`
- **Files committed:**
  - `package.json`
  - `server/src/utils/fileContentHash.ts`
  - `server/tests/fileContentHash.test.ts`

## Test Results

```
# Focused
node --import tsx --test server/tests/fileContentHash.test.ts
→ 1 pass, 0 fail

# Full suite
npm test
→ 77 pass, 0 fail (includes new md5File test)
```

## Self-Review

### Correctness

- `md5File` uses Node `crypto.createHash("md5")` with `fs.createReadStream` — streams large files without loading into memory.
- Returns lowercase hex via `hash.digest("hex")` (Node default).
- Test validates: 32-char length, lowercase, content change produces different hash.

### Brief compliance

- Dependencies match brief exactly.
- Test and implementation files match brief verbatim.
- TDD flow followed: failing test → implement → pass.

### Concerns

1. **`package-lock.json` not committed** — File is listed in `.gitignore` and is not tracked by git. `npm install` updated local `package-lock.json` but it cannot be staged. Reproducible installs rely on `package.json` semver ranges only unless lockfile policy changes.

2. **`better-sqlite3` native build scripts** — npm reported `allow-scripts` warning for `better-sqlite3@13.0.2` (`node-gyp rebuild`). Install succeeded on this machine; CI/other environments may need `npm approve-scripts better-sqlite3` or equivalent if native module fails to compile.

3. **Dependency unused in this task** — `better-sqlite3` is installed but not imported yet; expected per plan (Task 2+ builds `mediaMetaStore`).

### Unrelated WIP preserved

Did not stage or commit: LanShare UI, PlyrPlayer, vite host, docs, localFiles routes/store, progress files.

## Files Created/Modified (Task 1 scope)

| File | Change |
|------|--------|
| `package.json` | +`better-sqlite3`, +`@types/better-sqlite3` |
| `server/src/utils/fileContentHash.ts` | New — `md5File` export |
| `server/tests/fileContentHash.test.ts` | New — md5File test |
| `package-lock.json` | Updated locally, gitignored |

## Ready for Task 2

`md5File` is available for cover-file content hashing in upcoming `mediaMetaStore` SQLite layer.
