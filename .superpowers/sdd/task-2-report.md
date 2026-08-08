# Task 2 Report: Vault SQLite schema (`app_config` + `cipher_store`)

## Status

**Complete** — schema, seed, startup wiring, and TDD test all passing.

## Branch

`feature/local-credential-encryption`

## Commit

```
feat(vault): add app-store sqlite schema and seed
```

Files committed:
- `server/src/utils/vaultDb.ts` (new)
- `server/tests/vaultDb.test.ts` (new)
- `server/src/index.ts` (modified)

## TDD Steps

| Step | Action | Result |
|------|--------|--------|
| 1 | Created `server/tests/vaultDb.test.ts` with schema seed test | — |
| 2 | `node --import tsx --test server/tests/vaultDb.test.ts` | FAIL — `ERR_MODULE_NOT_FOUND` (vaultDb not yet implemented) |
| 3 | Implemented `server/src/utils/vaultDb.ts` | — |
| 4 | Wired `ensureVaultDb()` in `server/src/index.ts` after `ensureSqliteDir()` | — |
| 5 | Re-ran test | **PASS** (1/1) |

## Implementation Summary

### Constants (from brief)

- `VAULT_DB_FILENAME = "app-store.db"`
- `CONFIG_ID_USER_KEY_ENABLED = "user_key_enabled"`
- `CIPHER_ID_CANARY = "test"`
- `USER_KEY_ENABLED_NOTE = "1 用户已启用密钥、0 用户未启用密钥"`

### Database

- Path: `path.join(ensureSqliteDir(), "app-store.db")`
- Engine: `better-sqlite3` with WAL journal mode
- Tables: `app_config`, `cipher_store` (exact DDL from brief)

### Seed

- `INSERT OR IGNORE` for `user_key_enabled` with content `"0"` and note
- Follow-up UPDATE if `content` or `note` is null/empty

### Exported APIs

All functions from the brief are implemented:

- `ensureVaultDb()`, `getVaultDb()`, `closeVaultDb()`
- `unixNow()` → `Math.floor(Date.now() / 1000)`
- `getConfigContent`, `upsertConfig`, `isUserKeyEnabled`, `setUserKeyEnabled`
- `upsertCipher`, `getCipher`, `deleteCipher`, `listCipherIds`, `deleteAllCiphers`
- `listCipherIds({includeCanary: false})` excludes `id = 'test'`

### Startup

`server/src/index.ts` calls `ensureVaultDb()` immediately after `ensureSqliteDir()`.

## Test Summary

```
▶ vaultDb
  ✔ creates tables and seeds user_key_enabled=0
ℹ tests 1 | pass 1 | fail 0
```

Verifies:
- DB file created at `$SQLITE_DIR/app-store.db`
- `isUserKeyEnabled()` returns `false`
- `getConfigContent("user_key_enabled")` returns `"0"`
- Seeded row has correct `USER_KEY_ENABLED_NOTE`

## Out of Scope (unchanged)

- Redis/COS/cryptoHelper/.env
- `client/src/pages/RedisPage.tsx`
- SDD progress/brief markdown files

## Concerns / Notes for Task 3+

1. **`deleteAllCiphers()`** deletes all rows including canary — suitable for wipe-reset; Task 3 may need explicit canary re-seed after wipe.
2. **Single-process singleton** — module-level `db` reference; `closeVaultDb()` resets for tests; production server holds one connection (consistent with other stores).
3. **No migration path** — first launch creates fresh schema; acceptable for Phase 1.

## Next Task

Task 3: vault session service (unlock, canary verify, reencrypt) — consumes `vaultDb`, `vaultCrypto`, `deviceKey`.
