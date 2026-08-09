### Task 4: Client HTTP + two-column TencentCosPage

**Files:**
- Modify: `client/src/http/tencentCos.ts`
- Modify: `client/src/pages/TencentCosPage.tsx`
- Add types for `CosConnection` in `client/src/types/` (or extend TencentCos.d.ts lightly)

**Interfaces:**
- `listConnections` / `createConnection` / `updateConnection` / `deleteConnection`
- All existing methods take `connectionId` (first arg or options field)
- Page layout like RedisPage left card + right content
- `VaultUnlockModal` + `withVaultUnlock` for mutations and COS calls
- Connection modal: name, secretId, secretKey, customDomain as JSON textarea (validate parse) 鈥?YAGNI for fancy per-bucket UI
- localStorage keys: prefix with `connectionId` for breadcrumb / selected domain (e.g. `t_cos_${connectionId}_breadcrumb`)

- [ ] **Step 1: Update http client**

- [ ] **Step 2: Restructure page layout + connection state (`activeId`)**

- [ ] **Step 3: Wire vault unlock gating**

- [ ] **Step 4: Fix localStorage key names**

- [ ] **Step 5: Manual smoke checklist in report** (create conn 鈫?list buckets 鈫?browse 鈫?upload)

- [ ] **Step 6: Commit only if user requested**

---
