# Task 3 Report: Rewrite tencentCos routes for multi-connection

**Status:** Complete (GREEN)

## Deliverables

| File | Action |
|------|--------|
| `server/src/routes/tencentCos.ts` | Full rewrite: removed module `cos` + `COS_*` env; connection CRUD; `connectionId` on all COS ops |

## Routes

### New (connection CRUD)

| Method | Path | Vault | Notes |
|--------|------|-------|-------|
| GET | `/tencentCos/connections` | No | `listCosAccounts()` — id, name, customDomain, updateAt |
| POST | `/tencentCos/connections` | Yes (store) | body: name, secretId, secretKey, customDomain? |
| PUT | `/tencentCos/connections/:id` | Yes (store) | empty secretId/secretKey preserves existing |
| DELETE | `/tencentCos/connections/:id` | Yes (store) | 404 if missing |

### Updated (require `connectionId`)

| Method | Path | connectionId source |
|--------|------|---------------------|
| POST | `/getService` | JSON body; optional `Region` |
| POST | `/upload` | multipart field |
| POST | `/list` | JSON body |
| POST | `/delete` | JSON body |
| POST | `/getBucketDomain` | JSON body + per-bucket customDomain merge |
| POST | `/url` | JSON body |
| POST | `/createFolder` | JSON body |

Missing `connectionId` → `Result.error(400, "connectionId is required")`.

## Refactors

- `headObject(cos, …)`, `getUrl(cos, …)`, `getFiles(cos, …)` take COS instance from `getCosClient(connectionId)`.
- `getBucketDomain`: merges `customDomain[bucket]` as `{ Status: ENABLED, Name, Type }` from stored `{ name, type }`.
- `handleError` / `resolveCos` / `requireConnectionId` helpers aligned with `redis.ts` Result pattern.
- Removed `console.log` debug in upload handler.

## Smoke

```
node --import tsx -e "import './server/src/routes/tencentCos.ts'"  # exit 0
npx tsc -p tsconfig.json --noEmit  # no errors in tencentCos.ts (pre-existing errors elsewhere)
```

## Concerns / follow-ups

- **Task 4 (client):** All COS HTTP calls must send `connectionId`; upload multipart must include `connectionId` field. Existing client will 400 until updated.
- **No COS client cache:** `getCosClient` creates a new SDK instance per request (matches Task 2 brief); optional cache deferred.
- **Redis vs COS CRUD verbs:** COS uses PUT/DELETE per spec; Redis still uses POST `…/update` / `…/delete` — intentional per task brief.

## Out of scope

- Client UI (Task 4)
- Commit / branch (user constraint)
