# Tencent COS Multi-Account Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace single `.env` COS credentials with multi-connection SQLite `cos_account` (vault-encrypted secrets), Redis-like two-column UI, and per-bucket custom domains — without migrating old `.env` values.

**Architecture:** `cosAccountStore` owns CRUD on `cos_account` in `app-store.db`. List is public; mutate/COS SDK calls use `requireVaultUnlocked()` and decrypt secrets. Routes take `connectionId` and build a per-request (or short-cached) COS client. Frontend: left connections / right existing browser; reuse `VaultUnlockModal`. Path cache stays in localStorage keyed by `connectionId`.

**Tech Stack:** Fastify, cos-nodejs-sdk-v5, better-sqlite3, vault crypto/session, React 19, Ant Design 6, `node --import tsx --test`

## Global Constraints

- Spec: `docs/superpowers/specs/2026-08-09-tencent-cos-multi-account-design.md`
- Table `cos_account`: `id, update_at, name, secret_id_enc, secret_key_enc, custom_domain` (JSON map); **no** `browse_cache_path`; **no** `has_secret*`
- `custom_domain`: `Record<bucket, Array<{ name: string; type: string }>>`, default `{}`
- Encrypt secrets with vault; empty secret on update = keep existing
- List connections without unlock; create/update/delete + all COS APIs require unlock when user key enabled
- Wipe/reset clears entire `cos_account`
- No `.env` migration; remove runtime `COS_SECRET_*` / `COS_REGION` / `COS_CDN_DOMAINS` usage
- Reuse `nextSnowflakeId`, `requireVaultUnlocked`, `VaultUnlockModal` (from Redis vault work if present)
- Commits: only if user requests
- Tests: focused `node --import tsx --test` files per task

## File Structure

| File | Responsibility |
|------|----------------|
| `server/src/utils/vaultDb.ts` | `CREATE TABLE cos_account` |
| `server/src/utils/cosAccountStore.ts` | CRUD + encrypt + customDomain parse |
| `server/src/utils/vaultService.ts` | Reencrypt/deleteAll cos accounts on key lifecycle |
| `server/src/utils/cosClient.ts` | `getCosClient(connectionId)` → COS instance |
| `server/src/routes/tencentCos.ts` | Connection CRUD + inject connectionId into ops |
| `server/tests/cosAccountStore.test.ts` | Store + vault gate tests |
| `server/tests/vaultService.test.ts` | Extend wipe/reencrypt for cos_account |
| `client/src/http/tencentCos.ts` | Connection APIs + pass connectionId |
| `client/src/pages/TencentCosPage.tsx` | Left/right layout + vault gating |
| `client/src/types/TencentCos.d.ts` or small Connection types | Public DTO types |
| `.env.example` / `CLAUDE.md` | Mark COS env vars obsolete |

---

### Task 1: Schema + cosAccountStore (TDD)

**Files:**
- Create: `server/src/utils/cosAccountStore.ts`
- Create: `server/tests/cosAccountStore.test.ts`
- Modify: `server/src/utils/vaultDb.ts`

**Interfaces:**
- Produces:
  - `CosCustomDomainMap = Record<string, Array<{ name: string; type: string }>>`
  - `CosAccountPublic = { id: string; name: string; customDomain: CosCustomDomainMap; updateAt: number }`
  - `CosAccountInput = { name: string; secretId?: string; secretKey?: string; customDomain?: CosCustomDomainMap }`
  - `listCosAccounts(): CosAccountPublic[]`
  - `createCosAccount(input): CosAccountPublic` — requireVaultUnlocked; require non-empty secrets on create
  - `updateCosAccount(id, input): CosAccountPublic` — empty/omitted secretId/secretKey keep old
  - `deleteCosAccount(id): void`
  - `getCosAccountSecrets(id): { secretId: string; secretKey: string; customDomain: CosCustomDomainMap }` — requireVaultUnlocked
  - `reencryptAllCosAccounts(fromKey, toKey): void`
  - `deleteAllCosAccounts(): void`

- [ ] **Step 1: Failing tests** (`SQLITE_DIR` temp pattern)

1. create + list returns name/customDomain; no secrets in public DTO  
2. user key on + locked → create throws 403  
3. getCosAccountSecrets decrypts  
4. update with `secretId: ""` / `secretKey: ""` keeps secrets; customDomain updates  
5. deleteAllCosAccounts empties table  
6. invalid customDomain JSON on write → 400  

- [ ] **Step 2: RED** — `node --import tsx --test server/tests/cosAccountStore.test.ts`

- [ ] **Step 3: Add table to `initSchema`** exactly as spec §3

- [ ] **Step 4: Implement store** mirroring `redisAccountStore` patterns (`nextSnowflakeId`, encrypt helpers, name unique)

- [ ] **Step 5: GREEN**

- [ ] **Step 6: Commit only if user requested**

---

### Task 2: Vault lifecycle + cosClient helper

**Files:**
- Modify: `server/src/utils/vaultService.ts`
- Create: `server/src/utils/cosClient.ts`
- Modify: `server/tests/vaultService.test.ts`

**Interfaces:**
- `getCosClient(connectionId: string): COS` — unlock + decrypt + `new COS({ SecretId, SecretKey })`
- Optional: Map cache by connectionId; clear entry on delete/update secrets / wipe
- Vault set/modify → `reencryptAllCosAccounts`; reset/wipe → `deleteAllCosAccounts`

- [ ] **Step 1: Tests** — create cos account under device key; setUserKey+modifyUserKey; secrets still decrypt; wipe clears cos rows

- [ ] **Step 2: Wire vaultService hooks** (same order as redis_account)

- [ ] **Step 3: Implement cosClient.ts**

```ts
import COS from "cos-nodejs-sdk-v5";
import {getCosAccountSecrets} from "./cosAccountStore.js";

export function getCosClient(connectionId: string): COS {
	const {secretId, secretKey} = getCosAccountSecrets(connectionId);
	return new COS({SecretId: secretId, SecretKey: secretKey});
}
```

(Add cache later only if needed.)

- [ ] **Step 4: GREEN** vault + cosAccountStore tests

- [ ] **Step 5: Commit only if user requested**

---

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

- [ ] **Step 4: Smoke via tests or manual** — at least one route-level test optional; store tests remain source of truth

- [ ] **Step 5: Commit only if user requested**

---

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
- Connection modal: name, secretId, secretKey, customDomain as JSON textarea (validate parse) — YAGNI for fancy per-bucket UI
- localStorage keys: prefix with `connectionId` for breadcrumb / selected domain (e.g. `t_cos_${connectionId}_breadcrumb`)

- [ ] **Step 1: Update http client**

- [ ] **Step 2: Restructure page layout + connection state (`activeId`)**

- [ ] **Step 3: Wire vault unlock gating**

- [ ] **Step 4: Fix localStorage key names**

- [ ] **Step 5: Manual smoke checklist in report** (create conn → list buckets → browse → upload)

- [ ] **Step 6: Commit only if user requested**

---

### Task 5: Docs cleanup + regression

**Files:**
- Modify: `.env.example`, `CLAUDE.md` (COS vars → obsolete / optional historical)
- Grep `COS_SECRET|COS_CDN|COS_REGION` in `server/src` + `client/src` — should be gone from runtime

- [ ] **Step 1: Grep and remove dead env usage**

- [ ] **Step 2: Update docs**

- [ ] **Step 3: Run**

```bash
node --import tsx --test server/tests/cosAccountStore.test.ts server/tests/vaultService.test.ts
npm test
```

- [ ] **Step 4: Commit only if user requested**

---

## Spec coverage

| Spec item | Task |
|-----------|------|
| `cos_account` schema + custom_domain map | Task 1 |
| Vault encrypt / no has_secret / no browse_cache_path | Task 1 |
| Vault reencrypt + wipe | Task 2 |
| connectionId + per-conn COS client | Task 2–3 |
| Domain merge per bucket | Task 3 |
| Two-column UI + VaultUnlockModal | Task 4 |
| localStorage + connectionId | Task 4 |
| Drop `.env` runtime + docs | Task 5 |
