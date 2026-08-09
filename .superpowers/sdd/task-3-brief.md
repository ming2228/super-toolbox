### Task 3: Rewrite tencentCos routes

**Files:**
- Modify: `server/src/routes/tencentCos.ts` (large)

**Interfaces:**
- Remove module-level `cos` and `CUSTOM_CDN_DOMAINS_MAP` / `process.env.COS_*`
- Add connection CRUD routes under `/tencentCos/connections`
- Every existing handler: read `connectionId` from body (multipart field for upload); `const cos = getCosClient(connectionId)`
- Refactor `headObject` / `getUrl` / upload helpers to accept `cos` instance or connectionId
- `getBucketDomain`: merge `customDomain[Bucket]` as ENABLED DomainRules (`Name`, `Type` from stored `{name,type}`)
- `getService`: optional Region from request body (no env default required)

- [ ] **Step 1: Add connection CRUD handlers** using cosAccountStore + Result wrap

- [ ] **Step 2: Thread connectionId through all COS ops**; reject 400 if missing

- [ ] **Step 3: Domain merge** replace env map

- [ ] **Step 4: Smoke via tests or manual** 鈥?at least one route-level test optional; store tests remain source of truth

- [ ] **Step 5: Commit only if user requested**

---
