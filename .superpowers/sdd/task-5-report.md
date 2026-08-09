# Task 5 Report: Home page UI — layout + key modals

**Status:** Done  
**Branch:** `feature/local-credential-encryption`  
**Commit:** `276e354` — `feat(vault): home key controls and tool tile grid`

## Files

| File | Action |
|------|--------|
| `client/src/http/vault.ts` | Created — status/set-key/unlock/modify-key/reset-to-default/wipe-reset/lock/ciphers |
| `client/src/http/index.ts` | Export `vault` |
| `client/src/http/defaultInstance.ts` | Added `put` for `PUT /vault/ciphers/:id` |
| `client/src/pages/HomePage.tsx` | Fixed header + scrollable tile grid + Set/Unlock/Manage modals |
| `client/src/App.css` | `.home-page*` layout classes |

**Not touched:** `RedisPage.tsx` (left unstaged).

## UI behavior

- Header button:
  - `!userKeyEnabled` → `设置密钥` → SetKey modal (key/confirm + idle timeout number + minutes/hours)
  - `userKeyEnabled && !unlocked` → `输入密钥` → Unlock modal; wipe Popconfirm when `failCount >= 3`
  - `userKeyEnabled && unlocked` → `设置密钥` → Manage: old key → 修改密钥 / 重置密钥 (reset-to-default, no wipe Popconfirm)
- Wipe copy: title `确认重置密钥？`; body and buttons per brief
- Unlock failure surfaces server message (expected `密钥不正确`); refreshes status for failCount
- Status refreshed on mount and after every successful key op

## Verification

- `npx tsc --noEmit -p client/tsconfig.json` — pass
- `GET http://localhost:3000/vault/status` — `code:200` (backend up)
- Full browser E2E (set → lock → 3 bad unlocks → wipe; manage reset keeps cipher) not run in this session

## Concerns

1. ~~Manage “下一步” only stores the old key client-side; canary check runs on modify/reset API call (no dedicated verify endpoint).~~ **Fixed:** “下一步” calls `POST /vault/unlock` with 30-minute idle to verify old key before choose step.
2. ~~`refreshStatus` silently leaves button disabled on failure.~~ **Fixed:** shows `message.error` on non-200 or network error.
3. ~~`validateFields()` rejections could become unhandled promise rejections.~~ **Fixed:** wrapped in try/catch in all modal submit handlers.

## Review fixes (post Task 5)

**Commit:** `4424c7c` — `fix(vault): harden home key modal UX`

### Changes

- Manage modal “下一步”: server-side verify via `vault.unlock({ key: oldKey, idleTimeout: 30, idleUnit: "minutes" })`; on failure show `密钥不正确` and stay on `oldKey`; loading on button during verify.
- `refreshStatus`: `message.error` when `getStatus` returns non-200 or throws.
- `handleSetKey`, `handleUnlock`, `handleManageOldKeyNext`, `handleModifyKey`: `validateFields()` wrapped in try/catch.

### Verification

```text
$ npx tsc --noEmit -p client/tsconfig.json
(exit 0, no output)
```
