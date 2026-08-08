# Task 6 Report: Spec sync + full test run

**Status:** Done  
**Branch:** `feature/local-credential-encryption`  
**Commit:** `90bbfa6` — `docs(vault): lock phase-1 schema names and idle policy`

## Steps

| Step | Result |
|------|--------|
| `npm test` | 86/86 pass (36 suites, ~1s) |
| Spec §3.8.4 locked | `app_config`, `cipher_store`, `.sqlite/app-store.db`, canary `test`, sliding idle on `/vault` |
| Status header + §6 | Phase 1 implemented on branch; idle + schema rows filled |
| CLAUDE.md | Added `/vault` + `.sqlite/app-store.db` bullet under Routes |

## Spec changes

- Top status: no longer「禁止开始实现」; notes Phase 1 on branch
- §3.8.1/3.8.2: table names locked (`app_config`, `cipher_store`)
- §3.8.4: replaced「待你定」with locked-decisions table
- §3.3 + §6: sliding idle on vault API use

## Test summary

```
ℹ tests 86  pass 86  fail 0
```

Includes vault suites: `vaultCrypto`, `vaultDb`, `vaultService`.

---

## Review fixes (set-key guard + verify-key)

**Status:** Done  
**Commit:** `cb56ba7` — `fix(vault): guard set-key and verify without session side effects`

### Changes

| Fix | Description |
|-----|-------------|
| setUserKey guard | Throws 400 `已设置用户密钥，请使用修改密钥` when user key already enabled |
| verifyUserKey | New service + `POST /vault/verify-key`; no session/idle/failCount side effects |
| HomePage manage | "下一步" uses `vault.verifyKey` instead of `unlock` with hard-coded 30 min |

### Test summary

```
vaultService.test.ts: 5/5 pass
client tsc --noEmit: pass
```

New cases: `setUserKey twice fails with guard message`, `verifyUserKey checks key without session or failCount side effects`.

## Out of scope (unchanged)

- Redis/COS/env migration not touched
- `RedisPage.tsx` left unstaged

## Self-review (brief checklist)

- Phase 1 coverage: SQLite schema, device key, canary `test`, flows A/B/C2, home UI, no Redis/COS migration ✓
- Placeholders: table names, canary id, idle policy locked ✓
- Type consistency: `idleUnit` minutes/hours, config id `user_key_enabled` ✓
