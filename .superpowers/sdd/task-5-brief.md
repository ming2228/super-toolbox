### Task 5: Docs cleanup + regression

**Files:**
- Modify: `.env.example`, `CLAUDE.md` (COS vars 鈫?obsolete / optional historical)
- Grep `COS_SECRET|COS_CDN|COS_REGION` in `server/src` + `client/src` 鈥?should be gone from runtime

- [ ] **Step 1: Grep and remove dead env usage**

- [ ] **Step 2: Update docs**

- [ ] **Step 3: Run**

```bash
node --import tsx --test server/tests/cosAccountStore.test.ts server/tests/vaultService.test.ts
npm test
```

- [ ] **Step 4: Commit only if user requested**

---
