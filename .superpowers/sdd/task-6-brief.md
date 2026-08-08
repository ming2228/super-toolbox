### Task 6: Spec sync + full test run

**Files:**
- Modify: `docs/superpowers/specs/2026-08-08-local-credential-encryption-requirements.md` — set table names / canary id / idle sliding as confirmed; Phase-1 status note
- Modify: `CLAUDE.md` — one short bullet under Architecture for `/vault` + `.sqlite/app-store.db` (optional but useful)

- [ ] **Step 1: Run full server tests**

```bash
npm test
```

Expected: all existing tests still pass; new vault tests pass.

- [ ] **Step 2: Update spec §3.8.4 locked decisions**

Record:
- Tables: `app_config`, `cipher_store`; file `app-store.db`
- Canary id: `test`
- Idle: sliding on vault API use

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/specs/2026-08-08-local-credential-encryption-requirements.md CLAUDE.md
git commit -m "$(cat <<'EOF'
docs(vault): lock phase-1 schema names and idle policy

EOF
)"
```

---

## Self-Review

**1. Spec coverage (Phase 1):**
- SQLite `.sqlite/` + startup schema → Tasks 2, existing sqlitePath
- Device key + AES-GCM → Task 1
- user_key_enabled + canary row `test` → Tasks 2–3
- Flows A/B/C2 + wipe after 3 fails → Task 3–5
- Home button states + grid scroll → Task 5
- No Redis/COS/env migration → Global Constraints + no tasks touching those files

**2. Placeholder scan:** Table names, canary id, idle policy locked in Global Constraints; no TBD steps.

**3. Type consistency:** `idleUnit: "minutes"|"hours"`, canary id `test`, config id `user_key_enabled` used consistently across tasks.

**Out of scope gaps (intentional):** Redis page dual security UI left as-is until Phase 2; business features do not yet call `putCipherPlain` except via `/vault/ciphers/:id` helper for verification.
