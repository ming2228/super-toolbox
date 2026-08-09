# Task 2 Report: Vault lifecycle + cosClient helper

**Status:** Complete (GREEN)

## Deliverables

| File | Action |
|------|--------|
| `server/src/utils/vaultService.ts` | Wired `reencryptAllCosAccounts` on set/modify; `deleteAllCosAccounts` on reset/wipe (same order as redis) |
| `server/src/utils/cosClient.ts` | New `getCosClient(connectionId)` — unlock + decrypt + `new COS({ SecretId, SecretKey })` |
| `server/tests/vaultService.test.ts` | +2 tests: cos reencrypt round-trip; reset/wipe clears cos rows |

## Tests

```
node --import tsx --test server/tests/vaultService.test.ts server/tests/cosAccountStore.test.ts
# 18 pass, 0 fail (12 vaultService + 6 cosAccountStore)
```

## vaultService hooks (mirrors redis_account)

- `setUserKey`: `reencryptAllCosAccounts(fromKey, input.key)` after redis reencrypt
- `modifyUserKey`: `reencryptAllCosAccounts(oldKey, newKey)` after redis reencrypt
- `resetToDefaultKey` / `wipeResetAfterFailures`: `deleteAllCosAccounts()` after `deleteAllRedisAccounts()`

## cosClient

- No instance cache (per brief; add later if Task 3 needs it)
- Not wired into `tencentCos` routes yet (Task 3)

## Out of scope

- Connection CRUD routes / UI (Task 3)
- Commit (user constraint)
