# Task 3 Review: `/localFiles/meta/*` HTTP routes

**Reviewer:** task-scoped gate  
**Base:** `a3e29fa31834b4988bd36e0fe33ba8a1994b8f0d`  
**Head:** `0a628a2ae157f3c1e3ba31fe56d2ceb225a94118`

## Verdicts

| Dimension | Verdict |
|-----------|---------|
| **Spec compliance** | ✅ |
| **Code quality** | **Approved** |

## Spec Compliance

**Met:**

- All six endpoints registered in `server/src/routes/localFiles.ts` before `/:project` catch-alls, with `meta` excluded in the catch-all guard.
- Helpers implemented per brief: `coverUrlFor`, `assertProjectFile` (extended), plus `resolveProjectRef`, `normalizeRelPath`, `publicRow`, `withCoverUrl`, `normalizeCoverMd5Param`.
- `POST /meta/resolve` — `{ projectId, path }` → public media row + optional `coverUrl`; persists via `resolveMediaItem` with `project.id`.
- `POST /meta/progress` — `assertProjectFile` → `resolveMediaItem` → MD5 match (409 on mismatch) → `updateProgress`.
- `POST /meta/cover` — multipart `projectId`, `contentMd5`, file; JPEG mimetype + 2MB cap; writes `getCoverAbsPath`; `markHasCover`.
- `GET /meta/cover/:contentMd5` — accepts bare md5 or `.jpg` suffix; 404 when missing; `image/jpeg` stream + cache header.
- `POST /meta/batch` — normalized paths → `batchByPaths` → rows with `coverUrl`.
- `GET /meta/recent` — `projectId` required; `limit` default 20, capped at 100 → `listRecent` + `coverUrl`.
- Consumes Task 1/2 deps: `getLocalFilesProjectById`, `getLocalFilesProjectByRoute`, `resolveProjectLocation`, `mediaMetaStore.*`, `getCoverAbsPath`.
- Commit `0a628a2` matches brief message; routes file only.

**Improvements over brief (acceptable):**

- `resolveProjectRef` accepts UUID **or** route (brief helper used `getLocalFilesProjectById` only; global constraint requires both).
- `assertProjectFile` adds explicit `existsSync` before `statSync` (clearer 404 for missing files).
- Progress uses strict re-resolve + 409 on MD5 mismatch (stricter than brief’s “or allow client-held md5” option — correct for security).

**Global constraints:**

| Constraint | Status | Evidence |
|------------|--------|----------|
| Meta routes before `/:project` catch-alls | ✅ | Registered at L326–493; catch-all guard blocks `meta` at L507 |
| Project id OR route accepted; DB stores `project.id` UUID | ✅ | `resolveProjectRef`; all store calls use `project.id` |
| Path must pass `resolveProjectLocation` (no path escape) | ✅ | `assertProjectFile` on resolve/progress; `resolveProjectPath` rejects `..` |
| Cover files on disk; GET returns JPEG | ✅ | `getCoverAbsPath` → `covers/{md5}.jpg`; `reply.type("image/jpeg")` stream |
| Progress must not trust client MD5 blindly | ✅ | Re-resolves file via `resolveMediaItem`; 409 if `contentMd5` ≠ resolved |

**Gaps (non-blocking):**

- Brief Step 2 manual curl smoke not run (report documents skip; no configured project/mp4 in session).
- Brief Step 3 commit conditional on user request — commit exists; procedural note only.

## Code Quality

Route module follows existing patterns: `Result.ok` / `Result.error`, `wrapError` for thrown errors, tab indentation, Chinese user-facing messages consistent with the rest of `localFiles.ts`. Input validation is present on all endpoints. Cover upload reuses global `@fastify/multipart` registration. Scope discipline: only `localFiles.ts` in Task 3 commit.

## Findings

### Critical

None.

### Important

1. **`batch` / `recent` / `updateProgress` responses may omit `coverUrl` when disk has cover** — `withCoverUrl` relies on `row.hasCover` from DB. Only `resolveMediaItem` runs `syncHasCoverWithDisk`. If a cover file exists on disk but the DB flag is stale (e.g. DB reset, manual file copy), `batch` and `recent` return `hasCover: false` and no `coverUrl` until the item is resolved again. Consider syncing cover state for read paths or exporting a route-level helper.

2. **Cover upload does not bind MD5 to project media** — `POST /meta/cover` validates project existence and MD5 format but does not require a prior `resolve` or verify the hash belongs to that project. `markHasCover` is a no-op when no row exists; the JPEG is still written. Acceptable for MVP (noted in implementer report) but allows orphan cover files and arbitrary-md5 uploads.

3. **Progress re-hash on cache miss can be expensive** — Every progress tick re-enters `resolveMediaItem`; when size/mtime cache misses, full-file MD5 runs. Correct for integrity; client throttle mitigates. Worth monitoring on large files.

### Minor

1. **GET cover error handling differs from other meta routes** — 404/500 paths use `reply.code(...).send(Result.error(...))` instead of `wrapError` / bare `Result.error`. Clients expecting JSON on failure get a wrapped body; success is a raw stream. Functional but inconsistent.

2. **`duration` on progress not validated** — Non-finite or negative `duration` could be stored if sent. Low impact; optional clamp/null reject.

3. **`contentMd5` on progress not format-validated** — Invalid strings fail at 409 (mismatch) rather than 400. Cover route validates hex; progress could mirror for clearer errors.

4. **No automated HTTP tests** — Route behavior (409 path, catch-all exclusion, cover stream) untested. Follow-up when frontend integration stabilizes.

5. **`updateProgress` upsert footgun (inherited from Task 2)** — Safe here because progress always calls `resolveMediaItem` first; standalone misuse would still seed `size=0` rows. Route layer enforces correct ordering.

## Strengths

- Defense in depth for routing: explicit `/meta/*` registration **and** catch-all `meta` block prevents shadowing by `/:project`.
- Progress integrity model is sound: file existence + location + fresh MD5 before accepting client position.
- Path normalization (`normalizeRelPath`) applied consistently on write paths.
- Cover GET hardens param via `path.basename` + hex regex; `.jpg` suffix stripping matches brief.
- `publicRow` strips internal fields; API surface is minimal and frontend-friendly.
- Self-report accurately documents trade-offs and skipped smoke test.

## Recommendation

**Approve for Task 4.** Spec and global constraints are satisfied; route layer correctly wires Task 2 store with resolve-before-progress ordering. Frontend can call `/localFiles/meta/*` with project UUID or route.

Optional follow-ups (non-blocking): sync `hasCover` on `batch`/`recent`/`updateProgress` responses; add HTTP smoke or integration tests; tighten cover upload to require resolved media row.
