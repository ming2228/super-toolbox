# Final fix: empty username on update

**Date:** 2026-08-09

## Bug
`updateRedisAccount` treated `username: ""` as explicit clear; edit form sends blank username → cleared stored credential.

## Fix
- `server/src/utils/redisAccountStore.ts`: empty/omitted username now keeps decrypted existing value (same as password).
- `client/src/pages/RedisPage.tsx`: username `extra` aligned with password copy on edit.
- `server/tests/redisAccountStore.test.ts`: regression — create with username, update with `username: ""` + new host → username unchanged, `hasUsername` true.

## Verification
`node --import tsx --test server/tests/redisAccountStore.test.ts` — all pass.
