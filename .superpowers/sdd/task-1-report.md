# Task 1 Report: Vault crypto + device key material

## Status: DONE

## Summary

Implemented vault-specific AES-256-GCM encryption helpers and device key material retrieval as specified in the task brief. Followed TDD: failing test first, then implementation, then green tests.

## Commits

| SHA | Subject |
|-----|---------|
| `5eee9c1` | feat(vault): add AES-GCM crypto and device key material |

## Files Changed (committed)

| File | Action |
|------|--------|
| `package.json` | Modified — added `node-machine-id@^1.1.12` |
| `server/src/utils/vaultCrypto.ts` | Created |
| `server/src/utils/deviceKey.ts` | Created |
| `server/tests/vaultCrypto.test.ts` | Created |

## Files Intentionally Not Modified

- `server/src/utils/cryptoHelper.ts` — Redis/COS still use `CONFIG_ENCRYPTION_KEY` (per task scope)
- `client/src/pages/RedisPage.tsx` — unrelated dirty file, left unstaged
- `.superpowers/sdd/*` — planning artifacts, not part of Task 1 commit

## TDD Steps Executed

1. **Install dependency** — `npm install node-machine-id` ✓
2. **Write failing test** — `server/tests/vaultCrypto.test.ts` created ✓
3. **Verify failure** — `ERR_MODULE_NOT_FOUND` for `vaultCrypto.js` ✓
4. **Implement `vaultCrypto.ts`** — AES-256-GCM with scrypt key derivation ✓
5. **Implement `deviceKey.ts`** — `machineIdSync(true)` wrapper ✓
6. **Run tests** — vaultCrypto 2/2 pass; full suite 82/82 pass ✓
7. **Commit** — only Task 1 files staged ✓

## Test Results

```
▶ vaultCrypto
  ✔ round-trips plaintext
  ✔ fails decrypt with wrong key
✔ vaultCrypto

Full suite: 82 tests, 82 pass, 0 fail
```

Command: `node --import tsx --test server/tests/vaultCrypto.test.ts` and `npm test`

## Implementation Details

### `vaultCrypto.ts`

- **`VAULT_CANARY_PLAIN`**: `"node-tools-key-canary-v1"` — exported for future vault unlock verification
- **Key derivation**: `scryptSync(keyMaterial, "node-tools-vault-v1", 32, {N:16384, r:8, p:1, maxmem:64MB})`
- **Encrypt layout**: `base64(iv[12] || authTag[16] || ciphertext)`
- **Decrypt**: validates auth tag via GCM; empty ciphertext throws `"密文为空"`
- **Separate from `cryptoHelper.ts`**: uses distinct salt (`node-tools-vault-v1` vs `node-tools-config-v1`)

### `deviceKey.ts`

- **`getDeviceKeyMaterial()`**: returns `machineIdSync(true)` (original machine id, stable across reboots)
- JSDoc warns not to log return value

## Self-Review

### Correctness

- Round-trip encrypt/decrypt verified by test
- Wrong key material triggers GCM auth failure (matches `/失败|fail|unable|auth|bad/i`)
- Random IV per encryption ensures different ciphertext for same plaintext
- Scrypt parameters match existing `cryptoHelper.ts` conventions (N=16384, r=8, p=1)

### Scope Compliance

- No changes to Redis/COS/.env migration paths
- No modification to existing `cryptoHelper.ts`
- No vault routes, storage, or UI — crypto primitives only (Phase 1 Task 1)

### Security Notes

- Key material is never logged in implementation code
- GCM provides authenticated encryption (tamper detection)
- Device key relies on OS machine id — acceptable for local-only default key material; master password layer will be added in later tasks

### Gaps / Concerns

1. **`package-lock.json` not committed** — brief listed it in `git add`, but `.gitignore` excludes `package-lock.json`. Only `package.json` was committed; lockfile exists locally with `node-machine-id` resolved.
2. **No unit test for `deviceKey.ts`** — brief did not require one; function is a thin wrapper around `node-machine-id`.
3. **No `@types/node-machine-id`** — package ships without types; acceptable for a one-liner wrapper.

## Verification Commands

```bash
node --import tsx --test server/tests/vaultCrypto.test.ts
npm test
git show --stat 5eee9c1
```

## Ready for Next Task

Task 1 deliverables complete. Downstream tasks can import:

```ts
import {vaultEncrypt, vaultDecrypt, VAULT_CANARY_PLAIN} from "./utils/vaultCrypto.js";
import {getDeviceKeyMaterial} from "./utils/deviceKey.js";
```
