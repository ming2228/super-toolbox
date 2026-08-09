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

