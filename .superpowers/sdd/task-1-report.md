# Task 1 Report: Backend hint storage + service + tests

**Status:** DONE  
**Date:** 2026-08-09  
**Branch:** master (in-place, no commit)

---

## Summary

Implemented optional plaintext vault key hint storage in `app_config`, wired through service layer and routes, with TDD coverage in `vaultService.test.ts`.

---

## TDD Evidence

### RED (before implementation)

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

Result: **2 failed / 7 total**

- `setUserKey stores hint; status returns it when locked; wipe clears` — `keyHint` was `undefined` (expected `"pet name"`)
- `modifyUserKey omit keeps hint; empty string clears; overlong rejects` — `keyHint` was `undefined` (expected `"remember me"`)

### GREEN (after implementation)

Same command:

Result: **7 passed / 7 total** (exit code 0)

---

## Files Changed

| File | Change |
|------|--------|
| `server/src/utils/vaultDb.ts` | Added `CONFIG_ID_USER_KEY_HINT`, `USER_KEY_HINT_NOTE`, `USER_KEY_HINT_MAX_LEN`, `getUserKeyHint`, `setUserKeyHint`, `clearUserKeyHint` |
| `server/src/utils/vaultService.ts` | Extended `getVaultStatus` with `keyHint`; optional `hint` on `setUserKey`/`modifyUserKey`; `clearUserKeyHint` in `resetToDefaultKey` and `wipeResetAfterFailures` |
| `server/src/routes/vault.ts` | Pass `hint` through on `POST /set-key` and `POST /modify-key` |
| `server/tests/vaultService.test.ts` | Added 2 hint-focused test cases |

**Not modified (per constraints):** client files, PlyrPlayer.tsx, Redis/COS.

---

## Implementation Details

### vaultDb

- Hint stored as `app_config` row `id = "user_key_hint"`.
- `getUserKeyHint()`: returns raw content if non-empty, else `null`.
- `setUserKeyHint(hint)`: trims, validates max 64 chars (400 on overlong), upserts.
- `clearUserKeyHint()`: upserts empty string (read side treats as null).

### vaultService

- `getVaultStatus().keyHint`: returns hint only when `userKeyEnabled === true`; otherwise `null` (hides stale DB rows per spec).
- `setUserKey`: after success, `setUserKeyHint(input.hint ?? "")`.
- `modifyUserKey`: if `input.hint !== undefined`, calls `setUserKeyHint`; omit preserves existing hint.
- `resetToDefaultKey` / `wipeResetAfterFailures`: call `clearUserKeyHint()`.

### Routes

- `POST /vault/set-key` and `POST /vault/modify-key` read optional `hint` from body and pass to service.

---

## Self-Review

| Check | Result |
|-------|--------|
| TDD order (tests first, RED then GREEN) | ✓ |
| Spec: hint optional, trim, max 64, 400 on overlong | ✓ |
| Spec: status hides hint when user key disabled | ✓ |
| Spec: modify omit keeps hint; empty clears | ✓ |
| Spec: wipe/reset clear hint | ✓ (wipe tested; reset wired in service) |
| No client changes | ✓ |
| No commit | ✓ |
| Constants match design doc UTF-8 strings | ✓ (`USER_KEY_HINT_NOTE = "用户密钥提示词（明文，可选）"`) |

---

## Concerns

1. **resetToDefaultKey hint clearing** — Implemented in service but not covered by a dedicated assertion in tests (existing reset test predates hint feature). Low risk; same `clearUserKeyHint()` path as wipe which is tested.
2. **No vaultDb unit tests** for hint helpers — Covered indirectly via vaultService integration tests; acceptable for Task 1 scope.

---

## Test Command

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

---

## Commits

None (per user/controller directive).

---

## Review Fix (2026-08-09)

Addressed Important review findings:

1. **`resetToDefaultKey` clears hint** — Extended `setUserKey reencrypts; resetToDefault clears all ciphers` test: set hint before reset, assert `getVaultStatus().keyHint === null` after `resetToDefaultKey`.
2. **Validate hint before irreversible key mutations** — Added `normalizeUserKeyHint(hint)` in `vaultDb.ts` (trim + 400 if > 64, no write). `setUserKeyHint` delegates to it. `setUserKey` / `modifyUserKey` call `normalizeUserKeyHint` before reencrypt/canary/enable; `setUserKeyHint` still runs after success.
3. **Overlong hint on setUserKey** — New test `setUserKey overlong hint rejects before enabling user key` asserts throw and `userKeyEnabled === false`.

### Test Command & Output

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

```
▶ vaultService
  ✔ setUserKey then unlock round-trip; wrong key increments failCount
  ✔ setUserKey reencrypts; resetToDefault clears all ciphers
  ✔ setUserKey twice fails with guard message
  ✔ verifyUserKey increments failCount on wrong key; success clears it without unlocking
  ✔ wipeResetAfterFailures only after 3 fails and clears ciphers
  ✔ setUserKey stores hint; status returns it when locked; wipe clears
  ✔ setUserKey overlong hint rejects before enabling user key
  ✔ modifyUserKey omit keeps hint; empty string clears; overlong rejects
✔ vaultService
ℹ tests 8
ℹ pass 8
ℹ fail 0
```

### Files Changed (review fix)

| File | Change |
|------|--------|
| `server/src/utils/vaultDb.ts` | Added `normalizeUserKeyHint`; `setUserKeyHint` uses it |
| `server/src/utils/vaultService.ts` | Pre-validate hint in `setUserKey` / `modifyUserKey` before mutations |
| `server/tests/vaultService.test.ts` | Reset hint assertion; new overlong `setUserKey` test |
