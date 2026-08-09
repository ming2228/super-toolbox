### Task 1: Backend hint storage + service + tests

**Files:**
- Modify: `server/src/utils/vaultDb.ts`
- Modify: `server/src/utils/vaultService.ts`
- Modify: `server/src/routes/vault.ts`
- Test: `server/tests/vaultService.test.ts`

**Interfaces:**
- Produces:
  - `CONFIG_ID_USER_KEY_HINT = "user_key_hint"`
  - `USER_KEY_HINT_NOTE = "鐢ㄦ埛瀵嗛挜鎻愮ず璇嶏紙鏄庢枃锛屽彲閫夛級"`
  - `USER_KEY_HINT_MAX_LEN = 64`
  - `getUserKeyHint(): string | null` 鈥?raw content if non-empty, else null
  - `setUserKeyHint(hint: string): void` 鈥?trim, length check, upsert
  - `clearUserKeyHint(): void` 鈥?upsert `""` or delete row
  - `getVaultStatus(): { userKeyEnabled; unlocked; failCount; keyHint: string | null }`
  - `setUserKey({ ..., hint?: string })`
  - `modifyUserKey({ ..., hint?: string })`

- [ ] **Step 1: Write failing tests**

Append to `server/tests/vaultService.test.ts`:

```ts
	it("setUserKey stores hint; status returns it when locked; wipe clears", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.setUserKey({
			key: "secret1",
			confirmKey: "secret1",
			idleTimeout: 30,
			idleUnit: "minutes",
			hint: "  pet name  ",
		});
		assert.equal(svc.getVaultStatus().keyHint, "pet name");
		clearVaultSession();
		assert.equal(svc.getVaultStatus().unlocked, false);
		assert.equal(svc.getVaultStatus().keyHint, "pet name");
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.equal(svc.getVaultStatus().keyHint, null);
	});

	it("modifyUserKey omit keeps hint; empty string clears; overlong rejects", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({
			key: "secret1",
			confirmKey: "secret1",
			idleTimeout: 30,
			idleUnit: "minutes",
			hint: "remember me",
		});
		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.equal(svc.getVaultStatus().keyHint, "remember me");
		svc.modifyUserKey({
			oldKey: "secret2",
			newKey: "secret3",
			confirmNewKey: "secret3",
			hint: "",
		});
		assert.equal(svc.getVaultStatus().keyHint, null);
		assert.throws(
			() =>
				svc.setUserKey({
					key: "secret9",
					confirmKey: "secret9",
					idleTimeout: 30,
					idleUnit: "minutes",
					hint: "x".repeat(65),
				}),
			/鎻愮ず|64|闀垮害/
		);
	});
```

Note: after wipe, `userKeyEnabled` is false so second `setUserKey` in overlong test works; if previous test left enabled state, ensure DB is fresh via `beforeEach` tmp dir (already isolated).

For overlong after clear: first test wipe leaves disabled; second test starts fresh `beforeEach` 鈥?OK.

Fix overlong case: after clearing hint with modify, call `setUserKey` would fail (already enabled). Change overlong to call `setUserKeyHint` via modifying with long hint, or test before set:

```ts
		assert.throws(
			() =>
				svc.modifyUserKey({
					oldKey: "secret3",
					newKey: "secret3",
					confirmNewKey: "secret3",
					hint: "x".repeat(65),
				}),
			/鎻愮ず|64|闀垮害/
		);
```

Use that instead of setUserKey for overlong.

- [ ] **Step 2: Run tests 鈥?expect FAIL**

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

Expected: FAIL on `keyHint` undefined / missing helpers.

- [ ] **Step 3: Implement `vaultDb` helpers**

Add after `CONFIG_ID_USER_KEY_ENABLED` block:

```ts
export const CONFIG_ID_USER_KEY_HINT = "user_key_hint";
export const USER_KEY_HINT_NOTE = "鐢ㄦ埛瀵嗛挜鎻愮ず璇嶏紙鏄庢枃锛屽彲閫夛級";
export const USER_KEY_HINT_MAX_LEN = 64;

export function getUserKeyHint(): string | null {
	const content = getConfigContent(CONFIG_ID_USER_KEY_HINT);
	if (content == null || content === "") return null;
	return content;
}

export function setUserKeyHint(hint: string): void {
	const trimmed = hint.trim();
	if (trimmed.length > USER_KEY_HINT_MAX_LEN) {
		throw Object.assign(new Error(`瀵嗛挜鎻愮ず鏈€澶?${USER_KEY_HINT_MAX_LEN} 涓瓧绗), {statusCode: 400});
	}
	upsertConfig(CONFIG_ID_USER_KEY_HINT, trimmed, USER_KEY_HINT_NOTE);
}

export function clearUserKeyHint(): void {
	upsertConfig(CONFIG_ID_USER_KEY_HINT, "", USER_KEY_HINT_NOTE);
}
```

- [ ] **Step 4: Wire `vaultService`**

Update `getVaultStatus`:

```ts
export function getVaultStatus(): {
	userKeyEnabled: boolean;
	unlocked: boolean;
	failCount: number;
	keyHint: string | null;
} {
	const userKeyEnabled = isUserKeyEnabled();
	return {
		userKeyEnabled,
		unlocked: !userKeyEnabled || isVaultUnlocked(),
		failCount: getUnlockFailCount(),
		keyHint: userKeyEnabled ? getUserKeyHint() : null,
	};
}
```

`setUserKey`: add optional `hint?: string`; after success `setUserKeyHint(input.hint ?? "")` (empty clears/sets blank).

`modifyUserKey`: add optional `hint?: string`; if `input.hint !== undefined` then `setUserKeyHint(input.hint)`.

`resetToDefaultKey` and `wipeResetAfterFailures`: call `clearUserKeyHint()`.

Import hint helpers from `vaultDb.js`.

- [ ] **Step 5: Routes**

In `set-key` and `modify-key` handlers, read `hint` from body and pass through.

- [ ] **Step 6: Run tests 鈥?expect PASS**

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

Expected: all pass.

- [ ] **Step 7: Commit only if user requested**

---
