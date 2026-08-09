# Redis Vault Accounts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store Redis connections in SQLite `redis_account` (same `app-store.db` as vault), encrypt username/password with vault crypto, replace Redis master-password flow with reusable vault unlock UI, and remove Redis data from `configs.json`.

**Architecture:** New `redisAccountStore` owns CRUD on `redis_account`. List is public metadata; mutate/connect call `requireVaultUnlocked()` and decrypt via `resolveActiveKeyMaterial()`. Vault set/modify reencrypts account ciphertext columns; wipe/reset deletes all rows. Frontend extracts `VaultUnlockModal`; RedisPage drops security modals and uses vault status.

**Tech Stack:** Fastify, better-sqlite3, existing vaultCrypto/vaultService, React 19, Ant Design 6, `node --import tsx --test`

## Global Constraints

- Spec: `docs/superpowers/specs/2026-08-09-redis-vault-accounts-design.md`
- DB: `.sqlite/app-store.db`; table `redis_account` as in spec (incl. `has_username` / `has_password`; **no** `create_at`)
- Encrypt username + password with `vaultEncrypt` / `vaultDecrypt`; metadata plaintext
- No migration of old `passwordEnc`; delete `configs.json` `redis` + `security` after cutover; keep `localFiles`
- List without unlock; create/update/delete/connect require unlock when user key enabled
- Wipe/reset clears entire `redis_account` table
- Remove Redis master-password APIs/UI and Redis dependency on `CONFIG_ENCRYPTION_KEY`
- Commits: only if user requests (user preference)
- Tests: `node --import tsx --test server/tests/**/*.test.ts` (focused files per task)

## File Structure

| File | Responsibility |
|------|----------------|
| `server/src/utils/snowflake.ts` | Generate string snowflake IDs |
| `server/src/utils/vaultDb.ts` | Create `redis_account` table in `initSchema` |
| `server/src/utils/redisAccountStore.ts` | CRUD + encrypt/decrypt + list public DTOs |
| `server/src/utils/vaultService.ts` | Reencrypt/clear redis accounts on key lifecycle; export `requireVaultUnlocked` |
| `server/src/utils/redisService.ts` | Use `getRedisAccountForConnect` instead of configStore |
| `server/src/utils/redisKeyTreeScan.ts` | Same config source switch |
| `server/src/routes/redis.ts` | Drop master-password routes; vault gates; store CRUD |
| `server/src/utils/configStore.ts` | Remove Redis connection + security APIs; strip redis/security on load/save cleanup |
| `server/tests/redisAccountStore.test.ts` | Store + vault gate tests |
| `server/tests/vaultService.test.ts` | Extend wipe/reencrypt covering redis_account |
| `client/src/components/VaultUnlockModal.tsx` | Shared unlock modal |
| `client/src/pages/HomePage.tsx` | Use shared modal for unlock |
| `client/src/pages/RedisPage.tsx` | Remove security UI; vault unlock gating |
| `client/src/http/redis.ts` | Drop token/master-password helpers |
| `client/src/types/Redis.d.ts` | Update Connection / drop ConfigStatus master fields |

---

### Task 1: Snowflake + schema + redisAccountStore (TDD)

**Files:**
- Create: `server/src/utils/snowflake.ts`
- Create: `server/src/utils/redisAccountStore.ts`
- Create: `server/tests/redisAccountStore.test.ts`
- Modify: `server/src/utils/vaultDb.ts` (`initSchema`)

**Interfaces:**
- Produces:
  - `nextSnowflakeId(): string`
  - `export type RedisAccountPublic = { id; name; host; port; db; tls; keyDelimiter?: string; hasUsername; hasPassword; updateAt: number }`
  - `export type RedisAccountInput = { name; host; port; db?; username?; password?; tls?; keyDelimiter? }`
  - `listRedisAccounts(): RedisAccountPublic[]` — no unlock
  - `createRedisAccount(input): RedisAccountPublic` — requires unlock via `requireVaultUnlocked`
  - `updateRedisAccount(id, input): RedisAccountPublic` — empty/omitted password keeps old
  - `deleteRedisAccount(id): void`
  - `getRedisAccountForConnect(id): { id; name; host; port; db; tls; keyDelimiter?; username; password }` — requires unlock + decrypt
  - `reencryptAllRedisAccounts(fromKey, toKey): void`
  - `deleteAllRedisAccounts(): void`

- [ ] **Step 1: Add failing store tests**

Create `server/tests/redisAccountStore.test.ts` with `SQLITE_DIR` temp dir pattern from `vaultService.test.ts`. Cases:

1. create + list: list works; `hasPassword` true when password set; public DTO has no password field
2. create without unlock when user key enabled → throws 403
3. getRedisAccountForConnect decrypts username/password
4. update with omitted password keeps old password
5. deleteAllRedisAccounts empties table

For case 2: `setUserKey` then `clearVaultSession` then `createRedisAccount` should throw.

- [ ] **Step 2: Run RED**

```bash
node --import tsx --test server/tests/redisAccountStore.test.ts
```

Expected: FAIL module not found / functions missing.

- [ ] **Step 3: Implement snowflake**

```ts
// server/src/utils/snowflake.ts
let seq = 0;
let lastMs = 0;
const EPOCH = 1704067200000n; // 2024-01-01 UTC
const WORKER = 1n;

export function nextSnowflakeId(): string {
	let ms = BigInt(Date.now());
	if (ms === lastMs) {
		seq = (seq + 1) & 0xfff;
		if (seq === 0) {
			while (ms <= lastMs) ms = BigInt(Date.now());
		}
	} else {
		seq = 0;
		lastMs = Number(ms);
	}
	lastMs = Number(ms);
	const id = ((ms - EPOCH) << 22n) | (WORKER << 12n) | BigInt(seq);
	return id.toString();
}
```

(Adjust if TypeScript bigint shift needs parentheses; keep monotonic.)

- [ ] **Step 4: Extend `vaultDb.initSchema`**

Add `CREATE TABLE IF NOT EXISTS redis_account (...)` and unique index exactly as spec §3 (including `has_username`, `has_password`).

- [ ] **Step 5: Implement `redisAccountStore.ts`**

- Use `vaultEncrypt`/`vaultDecrypt`, `resolveActiveKeyMaterial`, `requireVaultUnlocked` (define thin helper in `vaultService.ts` now if needed: throw 403 when `isUserKeyEnabled() && !isVaultUnlocked()`).
- Normalize `key_delimiter` like configStore (`:` → null).
- `username_enc`/`password_enc`: always encrypt string (empty allowed).
- Set `has_username`/`has_password` from `Boolean(plain.trim())` for username; password from non-empty plain.

- [ ] **Step 6: GREEN**

```bash
node --import tsx --test server/tests/redisAccountStore.test.ts
```

Expected: all pass.

- [ ] **Step 7: Commit only if user requested**

---

### Task 2: Vault lifecycle hooks for redis_account

**Files:**
- Modify: `server/src/utils/vaultService.ts`
- Modify: `server/tests/vaultService.test.ts`

**Interfaces:**
- Consumes: `reencryptAllRedisAccounts`, `deleteAllRedisAccounts`
- Produces: `requireVaultUnlocked()` exported; set/modify call reencrypt redis; reset/wipe call deleteAll

- [ ] **Step 1: Failing tests in vaultService.test.ts**

1. After `setUserKey` with a redis account created under device key, modify key → `getRedisAccountForConnect` still returns same password.
2. `wipeResetAfterFailures` / `resetToDefaultKey` → redis account count 0.

(Create account via redisAccountStore after ensureVaultDb.)

- [ ] **Step 2: RED then implement hooks in setUserKey / modifyUserKey / reset / wipe**

In `reencrypt` path after/with cipher reencrypt:

```ts
reencryptAllRedisAccounts(fromKey, toKey);
```

In reset/wipe after clear ciphers:

```ts
deleteAllRedisAccounts();
```

Export:

```ts
export function requireVaultUnlocked(): void {
	if (isUserKeyEnabled() && !isVaultUnlocked()) {
		throw Object.assign(new Error("请先解锁密钥"), {statusCode: 403});
	}
}
```

- [ ] **Step 3: GREEN vaultService + redisAccountStore tests**

- [ ] **Step 4: Commit only if user requested**

---

### Task 3: Redis routes + redisService/configStore cutover

**Files:**
- Modify: `server/src/routes/redis.ts`
- Modify: `server/src/utils/redisService.ts`
- Modify: `server/src/utils/redisKeyTreeScan.ts`
- Modify: `server/src/utils/configStore.ts`
- Modify: `server/tests/configStore.test.ts` (remove or rewrite Redis-password tests that depend on CONFIG_ENCRYPTION_KEY / master password)

**Interfaces:**
- `getRedisConnectionConfig(id)` moves to redisAccountStore as `getRedisAccountForConnect` (or thin alias)
- Routes: remove `/config/unlock`, `/config/master-password*`, `/config/lock` used for Redis master; replace `/config/status` with lightweight `{ connections }` from list **or** drop status and let client use vault + listConnections only
- Prefer: `GET /redis/config/status` → `{ connections: listRedisAccounts() }` without encryptionConfigured/masterPassword fields (update client types accordingly)
- All former `ensureAccess(token)` → `requireVaultUnlocked()` except **GET connections / status list** which stay open

- [ ] **Step 1: Switch redisService + redisKeyTreeScan imports to redisAccountStore.getRedisAccountForConnect**

- [ ] **Step 2: Rewrite redis routes**

- Remove getUnlockToken / master-password handlers
- list: no requireVaultUnlocked
- mutate + command routes: requireVaultUnlocked at start
- create/update/delete call redisAccountStore

- [ ] **Step 3: Strip configStore Redis + security**

- Delete Redis connection CRUD, master password, unlock session maps if unused
- On `loadConfigFile`/`saveConfigFileMutate`: if `redis` or `security` present, delete keys and persist (cleanup)
- Keep `localFiles` helpers
- Fix/remove `configStore.test.ts` cases for Redis encryption; keep localFiles tests if any

- [ ] **Step 4: Run**

```bash
node --import tsx --test server/tests/redisAccountStore.test.ts server/tests/vaultService.test.ts server/tests/configStore.test.ts
```

Fix until pass. Also run broader redis tests if they import configStore encryption:

```bash
node --import tsx --test server/tests/redisService.test.ts server/tests/cryptoHelper.test.ts
```

`cryptoHelper` may remain for now if still referenced; if zero refs, delete in this task or leave file (YAGNI: delete only if unused).

- [ ] **Step 5: Commit only if user requested**

---

### Task 4: VaultUnlockModal + HomePage + RedisPage

**Files:**
- Create: `client/src/components/VaultUnlockModal.tsx`
- Modify: `client/src/pages/HomePage.tsx`
- Modify: `client/src/pages/RedisPage.tsx`
- Modify: `client/src/http/redis.ts`
- Modify: `client/src/types/Redis.d.ts`

**Interfaces:**
- `VaultUnlockModalProps = { open: boolean; onCancel: () => void; onUnlocked: () => void }`
- Redis `Connection`: add `hasUsername`; `updateAt: number` (or keep ISO if mapping); remove reliance on `username` plaintext in list (use hasUsername); drop `createdAt` or map `updateAt` only per API
- Align list mapping with server public DTO

- [ ] **Step 1: Implement VaultUnlockModal**

Copy unlock form behavior from HomePage (key + idle timeout + wipe after 3 fails via status.failCount). Call `vault.unlock` / `vault.wipeReset`. On success `onUnlocked()`.

- [ ] **Step 2: HomePage unlock path uses VaultUnlockModal**

Replace inline unlock Modal body with the component (manage/set flows stay).

- [ ] **Step 3: Simplify client redis http**

- Remove `TOKEN_KEY`, `authHeaders`, `unlock`, `setMasterPassword`, `removeMasterPassword`, `lock`
- Stop sending unlock token headers
- Keep connections CRUD + command APIs

- [ ] **Step 4: RedisPage**

- Remove security/unlock master modals and SettingOutlined security entry
- Load connections via list (and/or status.connections)
- Use `vault.getStatus()` for gating
- Before create/update/delete/test/connect/commands: if `userKeyEnabled && !unlocked`, open `VaultUnlockModal`, on success retry
- Default key mode: no modal
- Connection type: show hasPassword/hasUsername; form still edits username/password when unlocked path

- [ ] **Step 5: Manual smoke checklist** (document in report)

1. No user key: add Redis conn + connect works  
2. Set user key on home: Redis list visible; connect prompts unlock; after unlock works  
3. Wipe reset: redis connections gone  

- [ ] **Step 6: Commit only if user requested**

---

### Task 5: Types cleanup + regression pass

**Files:**
- Touch any remaining `ConfigStatus` / `encryptionConfigured` references in client
- Update `docs` only if needed (spec already committed)
- Run full server test suite

- [ ] **Step 1: Grep and remove dead Redis master-password references**

```bash
rg "masterPassword|encryptionConfigured|redis_unlock_token|CONFIG_ENCRYPTION_KEY" client server/src -g "!*.md"
```

Fix stragglers related to Redis. Do not remove COS `.env` docs.

- [ ] **Step 2: Full test**

```bash
npm test
```

Expected: pass (or pre-existing failures unrelated — do not expand scope).

- [ ] **Step 3: Commit only if user requested**

---

## Spec coverage

| Spec item | Task |
|-----------|------|
| `redis_account` schema + snowflake | Task 1 |
| Encrypt user/pass; has_* flags | Task 1 |
| List open / mutate locked | Task 1, 3, 4 |
| Vault reencrypt + wipe table | Task 2 |
| Routes + remove master password | Task 3 |
| configs.json strip redis/security | Task 3 |
| VaultUnlockModal | Task 4 |
| RedisPage UX | Task 4 |
| Dead code grep / suite | Task 5 |
