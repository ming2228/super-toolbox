# Task 2 Review: mediaMetaStore (SQLite)

**Reviewer:** task-scoped gate  
**Base:** `a2c2682033ffcac9508a5c8f247c2339f1643cc4`  
**Head:** `a3e29fa31834b4988bd36e0fe33ba8a1994b8f0d`

## Verdicts

| Dimension | Verdict |
|-----------|---------|
| **Spec compliance** | ✅ |
| **Code quality** | **Approved** |

## Spec Compliance

**Met:**

- Files created per brief: `server/src/utils/mediaMetaStore.ts`, `server/tests/mediaMetaStore.test.ts`.
- All exported interfaces and functions match the brief: `MediaItemRow`, `getLocalFilesDataDir`, `getCoverAbsPath`, `resolveMediaItem`, `updateProgress`, `markHasCover`, `batchByPaths`, `listRecent`, `closeMediaMetaDb`.
- Test file matches the brief verbatim (rename + MD5 progress retention scenario).
- DB path: `{CONFIG_STORE_DIR || server/data}/localFiles/media-meta.db`; WAL journal mode; directory auto-created.
- Schema matches design spec: `media_item` with `PRIMARY KEY (project_id, content_md5)`, plus `idx_media_path` and `idx_media_recent`.
- `resolveMediaItem`: path-cache fast path on `(project_id, last_path)` when `size`/`mtime_ms` match; otherwise streams MD5 via `md5File`, upserts on conflict while preserving progress fields.
- `updateProgress`: upserts `position`, `duration`, `position_updated_at`, `last_path`.
- `markHasCover`, `batchByPaths`, `listRecent`, `closeMediaMetaDb` implemented as specified.
- Row mapping: `has_cover` 0/1 → `boolean`; timestamps via `toISOString()`.
- Covers stored on disk at `covers/{contentMd5}.jpg` (not in SQLite BLOB); `has_cover` synced with disk existence on resolve/cache hits.

**Global constraints:**

| Constraint | Status |
|------------|--------|
| Primary key `(project_id, content_md5)`; covers as files | ✅ |
| Path cache via `last_path` + `size` + `mtime` to skip rehash | ✅ |
| `CONFIG_STORE_DIR` isolation in tests | ✅ |
| Do not write into user media directories | ✅ — DB/covers under `getLocalFilesDataDir()` only; `md5File` reads media paths |

**Gaps (non-blocking):**

- Brief specifies only one integration test; `markHasCover`, `listRecent`, and cover-sync behavior are untested until Task 3+ (acceptable per brief scope).
- Commit (Step 5) is conditional on user request; commit `a3e29fa` exists — procedural note only.

## Code Quality

Implementation is clean, follows existing server util patterns (tabs, dynamic test imports, singleton DB with test teardown), and stays within Task 2 scope. `syncHasCoverWithDisk` is a sensible addition aligned with the brief’s cover/disk sync note. SQL uses parameterized queries throughout; empty-path guard in `batchByPaths` is reasonable defensive coding.

## Findings

### Critical

None.

### Important

1. **`updateProgress` upsert can seed incomplete rows** — The INSERT arm uses placeholder `size=0` and `mtime_ms=0`. Safe when called after `resolveMediaItem` (intended API flow), but a standalone `updateProgress` without prior resolve leaves a row with invalid stat metadata. Task 3 route layer should enforce resolve-first; consider documenting in JSDoc or rejecting insert-without-existing-row if stricter invariants are desired later.

2. **Ambiguous path cache when stale rows share `last_path`** — `selectByPath` uses `.get()` with no uniqueness on `(project_id, last_path)`. If content at a path is replaced in-place (different MD5, new row inserted) while an older row still references the same `last_path`, `.get()` returns an arbitrary match. Design spec accepts stale records (“残留无害”); size/mtime mismatch usually forces rehash, but identical stat metadata could yield a wrong cache hit. Low probability; worth awareness for future cleanup tooling, not a Task 2 blocker.

### Minor

1. **Test depth** — Only the brief-mandated rename/progress test exists. `markHasCover`, `listRecent`, path-cache hit (no rehash), and cover sync are unverified in isolation.

2. **`markHasCover` silent no-op** — UPDATE affects zero rows when the `(project_id, content_md5)` row is missing; no error surfaced. Acceptable if Task 3 always resolves first.

3. **Singleton DB lifecycle** — Module-level `db` singleton; `closeMediaMetaDb` resets for tests. Hot-reload or multi-worker deployments would need explicit lifecycle handling (expected MVP limitation; noted in implementer report).

4. **`syncHasCoverWithDisk` write on read** — Cache-hit and post-resolve paths may UPDATE `has_cover` when disk state diverges. Correct per spec; adds a write on read paths (acceptable for local tool scale).

## Strengths

- Correct rename scenario: MD5-based PK preserves progress across logical path change; `batchByPaths` returns updated metadata.
- ON CONFLICT in `resolveMediaItem` updates only path/stat fields — progress/duration/cover flags preserved on content re-association.
- `CONFIG_STORE_DIR` test isolation with `closeMediaMetaDb` + tmp dir cleanup prevents cross-test DB leakage.
- Scope discipline: only Task 2 files committed; unrelated LanShare WIP excluded.
- Self-report accurately documents footguns and test gaps.

## Recommendation

**Approve for Task 3.** Deliverables satisfy the task brief, design spec schema, and global constraints. Wire `/localFiles/meta/*` routes with resolve-before-progress ordering; add targeted tests for cover sync and `listRecent` when the API layer lands.
