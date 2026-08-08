# Task 4 Report: Vault HTTP routes

## Status
**Complete**

## Changes
- Created `server/src/routes/vault.ts` — 9 endpoints wrapping `vaultService` + `clearVaultSession`, errors via `wrap()`.
- Modified `server/src/index.ts` — registered `vaultRoutes` with prefix `/vault`.

## Routes
| Method | Path | Handler |
|--------|------|---------|
| GET | `/vault/status` | `getVaultStatus()` |
| POST | `/vault/set-key` | `setUserKey()` |
| POST | `/vault/unlock` | `unlockUserKey()` |
| POST | `/vault/modify-key` | `modifyUserKey()` |
| POST | `/vault/reset-to-default` | `resetToDefaultKey()` |
| POST | `/vault/wipe-reset` | `wipeResetAfterFailures()` |
| POST | `/vault/lock` | `clearVaultSession()` |
| PUT | `/vault/ciphers/:id` | `putCipherPlain()` |
| GET | `/vault/ciphers/:id` | `getCipherPlain()` → `{plaintext}` |

## Smoke test (PORT=3001, temp SQLITE_DIR)
```
GET  /vault/status           → 200, userKeyEnabled:false
POST /vault/set-key          → 200
PUT  /vault/ciphers/demo1    → 200
GET  /vault/ciphers/demo1    → 200, plaintext: {"password":"x"}
POST /vault/lock             → 200
GET  /vault/ciphers/demo1    → 403 (locked)
PUT  /vault/ciphers/test     → 400 (reserved id)
```
All expected behaviors confirmed.

## Commit
```
feat(vault): expose /vault HTTP APIs
```

## Notes / concerns
- `/vault` not added to `API_PREFIXES` in SPA notFoundHandler (production-only; dev unaffected).
- No client UI yet (Task 5+).

## Follow-up (pre Task 5)
- Added `/vault` to `API_PREFIXES` in `server/src/index.ts` so unknown `/vault/*` routes return JSON 404 instead of SPA `index.html` in production.
- Commit: `fix(vault): include /vault in SPA API_PREFIXES`
