# Local Credential Encryption (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Phase-1 vault: SQLite config + cipher tables under `.sqlite/`, device/user key flows on the home page, AES-256-GCM encrypt/decrypt for new cipher rows — without migrating Redis/COS/DB-migrate or changing existing `.env` usage.

**Architecture:** New `vault*` modules own a dedicated SQLite file `app-store.db`. Default key material is derived from OS machine-id via scrypt (never persisted). Optional user key is held only in server memory with sliding idle TTL; unlock validates by decrypting fixed row `id=test`. Home page hosts set/unlock/modify/reset UI and a scrollable tool tile grid. Existing `cryptoHelper` / Redis unlock stay untouched.

**Tech Stack:** Fastify 5, better-sqlite3, node-machine-id, Node crypto (AES-256-GCM + scrypt), React 19, Ant Design 6, Vite, `node --import tsx --test`

## Global Constraints

- Spec: `docs/superpowers/specs/2026-08-08-local-credential-encryption-requirements.md` §3.9 Phase 1 only
- Do **not** modify Redis `configStore` password encryption, Redis UI security modal, COS `.env` reads, or DB-migrate persistence
- Do **not** remove or rewrite `CONFIG_ENCRYPTION_KEY` / `COS_SECRET_*` in `.env`
- SQLite dir: project root `.sqlite/` (already gitignored); use existing `server/src/utils/sqlitePath.ts`
- DB file name: `app-store.db`
- Tables: `app_config` (`id VARCHAR(32)`, `update_at INTEGER`, `content TEXT`, `note TEXT`); `cipher_store` (`id VARCHAR(32)`, `update_at INTEGER`, `ciphertext TEXT`)
- Config row: `id=user_key_enabled`, `content` `0|1`, `note` exactly `1 用户已启用密钥、0 用户未启用密钥`
- Canary row: `cipher_store.id = test` (filter from business lists; never delete via normal secret delete)
- Canary plaintext constant: `node-tools-key-canary-v1`
- KDF salt constant: `node-tools-vault-v1` (independent of `CONFIG_ENCRYPTION_KEY`)
- Algorithm: AES-256-GCM; scrypt N=16384,r=8,p=1; key length 32
- User key min length: 6
- Idle timeout: **sliding** — any successful vault API that uses the session refreshes expiry; units minutes/hours; default 30 minutes
- Fail count: in-memory only; show wipe-reset after 3 consecutive unlock failures; reset on success or wipe
- API prefix: `/vault`
- Responses: `Result<T>` from `server/src/entity/Result.ts`
- Tests: `CONFIG_STORE_DIR` or `SQLITE_DIR` for isolation; `npm test` pattern `server/tests/**/*.test.ts`
- Commits: frequent, feat/fix scoped; Chinese UI copy as specified in spec

## File Structure

| File | Responsibility |
|------|----------------|
| `server/src/utils/vaultCrypto.ts` | scrypt derive + AES-GCM encrypt/decrypt (vault-only; no env key) |
| `server/src/utils/deviceKey.ts` | read machine-id → default key material string |
| `server/src/utils/vaultDb.ts` | open `app-store.db`, ensure tables + seed `user_key_enabled` |
| `server/src/utils/vaultSession.ts` | in-memory user key, idle TTL, fail count |
| `server/src/utils/vaultService.ts` | set/unlock/modify/reset/wipe + cipher CRUD + reencrypt-all |
| `server/src/routes/vault.ts` | HTTP routes |
| `server/src/index.ts` | `ensureVaultDb()` on startup; register `/vault` |
| `client/src/http/vault.ts` | API client |
| `client/src/http/index.ts` | export vault |
| `client/src/pages/HomePage.tsx` | header key button + modals + tool grid |
| `client/src/App.css` | home layout: fixed header, scrollable grid |
| `server/tests/vaultCrypto.test.ts` | crypto round-trip |
| `server/tests/vaultDb.test.ts` | schema seed |
| `server/tests/vaultService.test.ts` | key flows + reencrypt |
| `package.json` | add `node-machine-id` |

---

### Task 1: Vault crypto + device key material

**Files:**
- Create: `server/src/utils/vaultCrypto.ts`
- Create: `server/src/utils/deviceKey.ts`
- Create: `server/tests/vaultCrypto.test.ts`
- Modify: `package.json` (dependency `node-machine-id`)

**Interfaces:**
- Produces:
  - `export const VAULT_CANARY_PLAIN = "node-tools-key-canary-v1"`
  - `export function vaultEncrypt(plaintext: string, keyMaterial: string): string`
  - `export function vaultDecrypt(ciphertext: string, keyMaterial: string): string`
  - `export function getDeviceKeyMaterial(): string` — stable string for scrypt input (machine id); never log it

- [ ] **Step 1: Install dependency**

```bash
npm install node-machine-id
```

Expected: `package.json` dependencies include `node-machine-id`.

- [ ] **Step 2: Write failing crypto test**

Create `server/tests/vaultCrypto.test.ts`:

```ts
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {vaultDecrypt, vaultEncrypt} from "../src/utils/vaultCrypto.js";

describe("vaultCrypto", () => {
	it("round-trips plaintext", () => {
		const enc = vaultEncrypt("hello-secret", "user-pass-1");
		assert.notEqual(enc, "hello-secret");
		assert.equal(vaultDecrypt(enc, "user-pass-1"), "hello-secret");
	});

	it("fails decrypt with wrong key", () => {
		const enc = vaultEncrypt("hello-secret", "user-pass-1");
		assert.throws(() => vaultDecrypt(enc, "wrong"), /失败|fail|unable|auth|bad/i);
	});
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --import tsx --test server/tests/vaultCrypto.test.ts`  
Expected: FAIL (module not found)

- [ ] **Step 4: Implement `vaultCrypto.ts`**

```ts
import crypto from "crypto";

export const VAULT_CANARY_PLAIN = "node-tools-key-canary-v1";
const SCRYPT_OPTIONS = {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const VAULT_SALT = "node-tools-vault-v1";

function deriveVaultKey(keyMaterial: string): Buffer {
	return crypto.scryptSync(keyMaterial, VAULT_SALT, 32, SCRYPT_OPTIONS);
}

export function vaultEncrypt(plaintext: string, keyMaterial: string): string {
	const key = deriveVaultKey(keyMaterial);
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function vaultDecrypt(ciphertext: string, keyMaterial: string): string {
	if (!ciphertext) throw new Error("密文为空");
	const key = deriveVaultKey(keyMaterial);
	const buf = Buffer.from(ciphertext, "base64");
	const iv = buf.subarray(0, 12);
	const tag = buf.subarray(12, 28);
	const data = buf.subarray(28);
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
```

- [ ] **Step 5: Implement `deviceKey.ts`**

```ts
import {machineIdSync} from "node-machine-id";

/** Default key material from OS machine id. Do not log return value. */
export function getDeviceKeyMaterial(): string {
	return machineIdSync(true);
}
```

- [ ] **Step 6: Run tests**

Run: `node --import tsx --test server/tests/vaultCrypto.test.ts`  
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json server/src/utils/vaultCrypto.ts server/src/utils/deviceKey.ts server/tests/vaultCrypto.test.ts
git commit -m "$(cat <<'EOF'
feat(vault): add AES-GCM crypto and device key material

EOF
)"
```

---

### Task 2: Vault SQLite schema (`app_config` + `cipher_store`)

**Files:**
- Create: `server/src/utils/vaultDb.ts`
- Create: `server/tests/vaultDb.test.ts`
- Modify: `server/src/index.ts` — call `ensureVaultDb()` after `ensureSqliteDir()`

**Interfaces:**
- Consumes: `ensureSqliteDir` from `sqlitePath.ts`
- Produces:
  - `export const VAULT_DB_FILENAME = "app-store.db"`
  - `export const CONFIG_ID_USER_KEY_ENABLED = "user_key_enabled"`
  - `export const CIPHER_ID_CANARY = "test"`
  - `export const USER_KEY_ENABLED_NOTE = "1 用户已启用密钥、0 用户未启用密钥"`
  - `export function ensureVaultDb(): Database.Database`
  - `export function getVaultDb(): Database.Database`
  - `export function closeVaultDb(): void`
  - `export function unixNow(): number`
  - `export function getConfigContent(id: string): string | null`
  - `export function upsertConfig(id: string, content: string, note: string): void`
  - `export function isUserKeyEnabled(): boolean`
  - `export function setUserKeyEnabled(enabled: boolean): void`
  - `export function upsertCipher(id: string, ciphertext: string): void`
  - `export function getCipher(id: string): string | null`
  - `export function deleteCipher(id: string): void`
  - `export function listCipherIds(opts?: {includeCanary?: boolean}): string[]`
  - `export function deleteAllCiphers(): void`

- [ ] **Step 1: Write failing schema test**

```ts
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-db-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("vaultDb", () => {
	it("creates tables and seeds user_key_enabled=0", async () => {
		const {
			ensureVaultDb,
			isUserKeyEnabled,
			getConfigContent,
			USER_KEY_ENABLED_NOTE,
			CONFIG_ID_USER_KEY_ENABLED
		} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		assert.equal(isUserKeyEnabled(), false);
		assert.equal(getConfigContent(CONFIG_ID_USER_KEY_ENABLED), "0");
		const row = ensureVaultDb()
			.prepare(`SELECT note FROM app_config WHERE id = ?`)
			.get(CONFIG_ID_USER_KEY_ENABLED) as {note: string};
		assert.equal(row.note, USER_KEY_ENABLED_NOTE);
		assert.ok(fs.existsSync(path.join(tmp, "app-store.db")));
	});
});
```

- [ ] **Step 2: Run test — expect FAIL**

Run: `node --import tsx --test server/tests/vaultDb.test.ts`

- [ ] **Step 3: Implement `vaultDb.ts`**

Implement using `better-sqlite3`, path `path.join(ensureSqliteDir(), "app-store.db")`, `CREATE TABLE IF NOT EXISTS` for both tables, seed `user_key_enabled` with `INSERT OR IGNORE` then ensure note/content if missing:

```sql
CREATE TABLE IF NOT EXISTS app_config (
  id VARCHAR(32) PRIMARY KEY NOT NULL,
  update_at INTEGER NOT NULL,
  content TEXT NOT NULL,
  note TEXT
);
CREATE TABLE IF NOT EXISTS cipher_store (
  id VARCHAR(32) PRIMARY KEY NOT NULL,
  update_at INTEGER NOT NULL,
  ciphertext TEXT NOT NULL
);
```

`unixNow()` → `Math.floor(Date.now() / 1000)`.  
`listCipherIds({includeCanary:false})` excludes `id='test'`.

- [ ] **Step 4: Wire startup**

In `server/src/index.ts` after `ensureSqliteDir()`:

```ts
import {ensureVaultDb} from "./utils/vaultDb.js";
ensureSqliteDir();
ensureVaultDb();
```

- [ ] **Step 5: Run test — expect PASS**

Run: `node --import tsx --test server/tests/vaultDb.test.ts`

- [ ] **Step 6: Commit**

```bash
git add server/src/utils/vaultDb.ts server/tests/vaultDb.test.ts server/src/index.ts
git commit -m "$(cat <<'EOF'
feat(vault): add app-store sqlite schema and seed

EOF
)"
```

---

### Task 3: Session + vaultService key flows

**Files:**
- Create: `server/src/utils/vaultSession.ts`
- Create: `server/src/utils/vaultService.ts`
- Create: `server/tests/vaultService.test.ts`

**Interfaces:**
- Consumes: vaultCrypto, deviceKey, vaultDb
- Produces `vaultSession.ts`:
  - `export function clearVaultSession(): void`
  - `export function setVaultSession(keyMaterial: string, idleTimeoutMs: number): void`
  - `export function getVaultSessionKey(): string | null` — null if missing/expired; sliding touch on hit
  - `export function isVaultUnlocked(): boolean`
  - `export function getUnlockFailCount(): number`
  - `export function recordUnlockFailure(): number` — returns new count
  - `export function resetUnlockFailures(): void`
- Produces `vaultService.ts`:
  - `export type IdleUnit = "minutes" | "hours"`
  - `export function idleToMs(value: number, unit: IdleUnit): number`
  - `export function getVaultStatus(): { userKeyEnabled: boolean; unlocked: boolean; failCount: number }`
  - `export function resolveActiveKeyMaterial(): string` — device key if disabled; session key if enabled+unlocked; else throw status 403 `请先输入密钥`
  - `export function setUserKey(input: { key: string; confirmKey: string; idleTimeout: number; idleUnit: IdleUnit }): void`
  - `export function unlockUserKey(input: { key: string; idleTimeout: number; idleUnit: IdleUnit }): void`
  - `export function modifyUserKey(input: { oldKey: string; newKey: string; confirmNewKey: string }): void`
  - `export function resetToDefaultKey(input: { oldKey: string }): void` — C2 reencrypt, no wipe
  - `export function wipeResetAfterFailures(): void` — B; throws if failCount < 3
  - `export function reencryptAllCiphers(fromKey: string, toKey: string): void`
  - `export function putCipherPlain(id: string, plaintext: string): void` — rejects id `test` from public use via `assertBusinessCipherId`
  - `export function getCipherPlain(id: string): string`
  - Internal helpers may write canary via `CIPHER_ID_CANARY`

**Behavior notes (implement exactly):**
- `setUserKey`: validate key===confirmKey && length>=6; `fromKey=getDeviceKeyMaterial()`; `reencryptAllCiphers`; write canary with new key; `setUserKeyEnabled(true)`; `setVaultSession`; `resetUnlockFailures`
- `unlockUserKey`: decrypt canary with key; on fail `recordUnlockFailure` + throw `密钥不正确`; on success session + reset failures
- `modifyUserKey`: verify oldKey via canary; reencrypt old→new; rewrite canary; refresh session with new key
- `resetToDefaultKey`: verify oldKey; reencrypt to device key; `deleteCipher('test')`; `setUserKeyEnabled(false)`; `clearVaultSession`
- `wipeResetAfterFailures`: require failCount>=3; `deleteAllCiphers()`; `setUserKeyEnabled(false)`; clear session + failures
- `getVaultStatus.unlocked`: `!userKeyEnabled || isVaultUnlocked()`

- [ ] **Step 1: Write service tests covering A/B/C flows**

```ts
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-svc-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {clearVaultSession, resetUnlockFailures} = await import("../src/utils/vaultSession.js");
	closeVaultDb();
	clearVaultSession();
	resetUnlockFailures();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("vaultService", () => {
	it("setUserKey then unlock round-trip; wrong key increments failCount", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, true);
		assert.equal(svc.getVaultStatus().unlocked, true);
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		clearVaultSession();
		assert.equal(svc.getVaultStatus().unlocked, false);
		assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 1);
		svc.unlockUserKey({key: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().unlocked, true);
		assert.equal(svc.getVaultStatus().failCount, 0);
	});

	it("reencrypts business cipher on setUserKey and resetToDefault", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {getDeviceKeyMaterial} = await import("../src/utils/deviceKey.js");
		const {vaultDecrypt} = await import("../src/utils/vaultCrypto.js");
		const {getCipher, CIPHER_ID_CANARY} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", JSON.stringify({password: "p@ss"}));
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 1, idleUnit: "hours"});
		assert.equal(svc.getCipherPlain("demo1"), JSON.stringify({password: "p@ss"}));
		assert.ok(getCipher(CIPHER_ID_CANARY));
		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.equal(getCipher(CIPHER_ID_CANARY), null);
		const enc = getCipher("demo1")!;
		assert.equal(vaultDecrypt(enc, getDeviceKeyMaterial()), JSON.stringify({password: "p@ss"}));
	});

	it("wipeResetAfterFailures only after 3 fails and clears ciphers", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", "x");
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.throws(() => svc.getCipherPlain("demo1"));
	});
});
```

- [ ] **Step 2: Run tests — expect FAIL**

Run: `node --import tsx --test server/tests/vaultService.test.ts`

- [ ] **Step 3: Implement `vaultSession.ts` and `vaultService.ts`**

Implement per Interfaces. Attach `statusCode: 403` on locked errors and `statusCode: 400` on validation via `Object.assign(new Error(msg), {statusCode})` (same pattern as `configStore`).

`idleToMs`: minutes → `value * 60_000`; hours → `value * 3_600_000`; reject `value < 1`.

`reencryptAllCiphers`: transaction; for each row in `cipher_store` decrypt with fromKey encrypt with toKey; update `update_at`.

- [ ] **Step 4: Run tests — expect PASS**

Run: `node --import tsx --test server/tests/vaultService.test.ts`

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/vaultSession.ts server/src/utils/vaultService.ts server/tests/vaultService.test.ts
git commit -m "$(cat <<'EOF'
feat(vault): session and key lifecycle service

EOF
)"
```

---

### Task 4: Vault HTTP routes

**Files:**
- Create: `server/src/routes/vault.ts`
- Modify: `server/src/index.ts` — `register(vaultRoutes, {prefix: "/vault"})`

**Interfaces:**
- Consumes: vaultService
- Produces routes:
  - `GET /vault/status`
  - `POST /vault/set-key` body `{key, confirmKey, idleTimeout, idleUnit}`
  - `POST /vault/unlock` body `{key, idleTimeout, idleUnit}`
  - `POST /vault/modify-key` body `{oldKey, newKey, confirmNewKey}`
  - `POST /vault/reset-to-default` body `{oldKey}`
  - `POST /vault/wipe-reset` body `{}` (failCount gate inside service)
  - `POST /vault/lock` — `clearVaultSession`
  - `PUT /vault/ciphers/:id` body `{plaintext: string}` — Phase-1 helper for storing encrypted blobs (reject `id===test`)
  - `GET /vault/ciphers/:id` — decrypt plaintext (requires active key)

Wrap errors:

```ts
function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}
```

- [ ] **Step 1: Implement `vault.ts` route module**

Follow style of `server/src/routes/redis.ts` (try/catch → Result).

- [ ] **Step 2: Register in `index.ts`**

```ts
import {vaultRoutes} from "./routes/vault.js";
await fastify.register(vaultRoutes, {prefix: "/vault"});
```

- [ ] **Step 3: Manual smoke (dev server)**

```bash
npm run dev:server
# other terminal:
curl -s http://localhost:3000/vault/status
curl -s -X POST http://localhost:3000/vault/set-key -H 'Content-Type: application/json' \
  -d '{"key":"secret1","confirmKey":"secret1","idleTimeout":30,"idleUnit":"minutes"}'
curl -s -X PUT http://localhost:3000/vault/ciphers/demo1 -H 'Content-Type: application/json' \
  -d '{"plaintext":"{\"password\":\"x\"}"}'
curl -s http://localhost:3000/vault/ciphers/demo1
```

Expected: status 200 JSON with `code:200`; cipher GET returns plaintext.

- [ ] **Step 4: Commit**

```bash
git add server/src/routes/vault.ts server/src/index.ts
git commit -m "$(cat <<'EOF'
feat(vault): expose /vault HTTP APIs

EOF
)"
```

---

### Task 5: Home page UI — layout + key modals

**Files:**
- Create: `client/src/http/vault.ts`
- Modify: `client/src/http/index.ts`
- Modify: `client/src/pages/HomePage.tsx`
- Modify: `client/src/App.css`

**Interfaces:**
- Produces client API mirroring Task 4
- UI states for header button:
  - `!userKeyEnabled` → label `设置密钥` → modal SetKey
  - `userKeyEnabled && !unlocked` → label `输入密钥` → modal Unlock (show wipe reset if `failCount >= 3`)
  - `userKeyEnabled && unlocked` → label `设置密钥` → modal Manage (修改密钥 / 重置密钥, both require old key first)

**Copy:**
- Unlock error: `密钥不正确`
- Wipe confirm title: `确认重置密钥？`
- Wipe confirm body: `重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。若仍记得密钥，可取消后继续尝试输入。`
- Buttons: `取消` / `确认重置`

- [ ] **Step 1: Add `client/src/http/vault.ts` and export from `http/index.ts`**

Use `defaultInstance` / `apiUrl("/vault")` same as `client/src/http/redis.ts` pattern (no unlock token header).

- [ ] **Step 2: Restyle HomePage layout**

Structure:

```tsx
<div className="home-page">
  <header className="home-page-header">
    <div>
      <Title level={2} style={{margin: 0}}>Node Tools</Title>
      <Text type="secondary">工具集</Text>
    </div>
    <Button type="primary" onClick={openKeyModal}>{buttonLabel}</Button>
  </header>
  <div className="home-page-grid-scroll">
    <div className="home-page-grid">
      {menuItems.map(... tile Card ...)}
    </div>
  </div>
  {/* Modals: SetKey / Unlock / Manage */}
</div>
```

CSS (`App.css`):

```css
.home-page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 16px 20px 0;
  box-sizing: border-box;
}
.home-page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-shrink: 0;
  padding-bottom: 12px;
}
.home-page-grid-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding-bottom: 24px;
}
.home-page-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 12px;
}
.home-page-grid .ant-card {
  height: 100%;
}
```

On mount: `vault.getStatus()` → local state. After every successful key op, refresh status.

Modals use Ant Design `Modal` + `Form` + `Input.Password` + `InputNumber` + `Select` for unit. Manage modal: steps — enter old key, then choose 修改 (new+confirm → modify-key) or 重置为默认 (→ reset-to-default, **no** wipe Popconfirm). Unlock modal: after failCount≥3 show Danger `重置密钥` opening Popconfirm then `wipe-reset`.

- [ ] **Step 3: Manual UI check**

Run `npm run dev`. Verify: header fixed; grid scrolls; button labels flip across set → lock session (refresh page or call lock) → unlock; 3 bad unlocks reveal wipe; manage reset keeps a previously PUT cipher (use curl to seed if no UI for put yet).

- [ ] **Step 4: Commit**

```bash
git add client/src/http/vault.ts client/src/http/index.ts client/src/pages/HomePage.tsx client/src/App.css
git commit -m "$(cat <<'EOF'
feat(vault): home key controls and tool tile grid

EOF
)"
```

---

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
