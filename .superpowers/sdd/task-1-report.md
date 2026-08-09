# Task 1 Report: Schema + cosAccountStore

**Status:** Complete (GREEN)

## Deliverables

| File | Action |
|------|--------|
| `server/src/utils/vaultDb.ts` | Added `cos_account` table + `idx_cos_account_name` per spec §3 |
| `server/src/utils/cosAccountStore.ts` | New store: CRUD, secrets decrypt, reencrypt, deleteAll |
| `server/tests/cosAccountStore.test.ts` | 6 TDD tests |

## Tests

```
node --import tsx --test server/tests/cosAccountStore.test.ts
# 6 pass, 0 fail
```

Also verified `redisAccountStore.test.ts` (7 pass) — schema change is additive.

## API Implemented

- `CosCustomDomainMap`, `CosAccountPublic`, `CosAccountInput`
- `listCosAccounts()` — no unlock required
- `createCosAccount()` — requires unlock; non-empty secretId/secretKey
- `updateCosAccount()` — empty/omitted secrets preserved; customDomain updatable
- `deleteCosAccount()`, `getCosAccountSecrets()`, `reencryptAllCosAccounts()`, `deleteAllCosAccounts()`

## Out of Scope (later tasks)

- `vaultService.ts` wipe/reencrypt hooks for `cos_account` (Task 2)
- `tencentCos` routes / UI (Task 3)

## Notes

- No `browse_cache_path` or `has_secret*` columns (per constraints).
- `customDomain` validated on write; invalid shape → 400.
- Mirrors `redisAccountStore` patterns: snowflake IDs, vault encrypt/decrypt, unique name index.
