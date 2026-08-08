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

