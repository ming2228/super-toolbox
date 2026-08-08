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

