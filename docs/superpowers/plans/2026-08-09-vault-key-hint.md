# Vault Key Hint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an optional plaintext key hint for vault user keys — set/modify on home modals, read-only on unlock, cleared on wipe/reset.

**Architecture:** Store hint in existing `app_config` row `user_key_hint`. Expose via `/vault/status` as `keyHint`. Optional `hint` on `set-key` / `modify-key`. HomePage forms wire the field; unlock modal shows it when present.

**Tech Stack:** Fastify vault routes, better-sqlite3 `app_config`, React/Ant Design HomePage, `node --import tsx --test`

## Global Constraints

- Spec: `docs/superpowers/specs/2026-08-09-vault-key-hint-design.md`
- Hint is **plaintext**, optional, max **64** chars after trim
- Config id: `user_key_hint`; note: `用户密钥提示词（明文，可选）`
- `keyHint: null` when no hint or `userKeyEnabled === false`
- `modify-key`: omit `hint` → keep; present (incl. `""`) → replace/clear
- Reset/wipe clears hint
- Do not migrate Redis/COS; do not encrypt the hint
- Tests: `node --import tsx --test server/tests/vaultService.test.ts`
- Commits only if user asks (user preference)

## File Structure

| File | Responsibility |
|------|----------------|
| `server/src/utils/vaultDb.ts` | Constants + get/set/clear hint helpers |
| `server/src/utils/vaultService.ts` | Status + set/modify/reset/wipe integrate hint |
| `server/src/routes/vault.ts` | Pass `hint` from body |
| `server/tests/vaultService.test.ts` | Hint lifecycle tests |
| `client/src/http/vault.ts` | Types + API payloads |
| `client/src/pages/HomePage.tsx` | Set / unlock / modify UI |

---

### Task 1: Backend hint storage + service + tests

**Files:**
- Modify: `server/src/utils/vaultDb.ts`
- Modify: `server/src/utils/vaultService.ts`
- Modify: `server/src/routes/vault.ts`
- Test: `server/tests/vaultService.test.ts`

**Interfaces:**
- Produces:
  - `CONFIG_ID_USER_KEY_HINT = "user_key_hint"`
  - `USER_KEY_HINT_NOTE = "用户密钥提示词（明文，可选）"`
  - `USER_KEY_HINT_MAX_LEN = 64`
  - `getUserKeyHint(): string | null` — raw content if non-empty, else null
  - `setUserKeyHint(hint: string): void` — trim, length check, upsert
  - `clearUserKeyHint(): void` — upsert `""` or delete row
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
			/提示|64|长度/
		);
	});
```

Note: after wipe, `userKeyEnabled` is false so second `setUserKey` in overlong test works; if previous test left enabled state, ensure DB is fresh via `beforeEach` tmp dir (already isolated).

For overlong after clear: first test wipe leaves disabled; second test starts fresh `beforeEach` — OK.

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
			/提示|64|长度/
		);
```

Use that instead of setUserKey for overlong.

- [ ] **Step 2: Run tests — expect FAIL**

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

Expected: FAIL on `keyHint` undefined / missing helpers.

- [ ] **Step 3: Implement `vaultDb` helpers**

Add after `CONFIG_ID_USER_KEY_ENABLED` block:

```ts
export const CONFIG_ID_USER_KEY_HINT = "user_key_hint";
export const USER_KEY_HINT_NOTE = "用户密钥提示词（明文，可选）";
export const USER_KEY_HINT_MAX_LEN = 64;

export function getUserKeyHint(): string | null {
	const content = getConfigContent(CONFIG_ID_USER_KEY_HINT);
	if (content == null || content === "") return null;
	return content;
}

export function setUserKeyHint(hint: string): void {
	const trimmed = hint.trim();
	if (trimmed.length > USER_KEY_HINT_MAX_LEN) {
		throw Object.assign(new Error(`密钥提示最多 ${USER_KEY_HINT_MAX_LEN} 个字符`), {statusCode: 400});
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

- [ ] **Step 6: Run tests — expect PASS**

```bash
node --import tsx --test server/tests/vaultService.test.ts
```

Expected: all pass.

- [ ] **Step 7: Commit only if user requested**

---

### Task 2: Client API + HomePage UI

**Files:**
- Modify: `client/src/http/vault.ts`
- Modify: `client/src/pages/HomePage.tsx`

**Interfaces:**
- Consumes: `VaultStatus.keyHint`, `setKey({hint?})`, `modifyKey({hint?})`

- [ ] **Step 1: Update `client/src/http/vault.ts`**

```ts
export type VaultStatus = {
	userKeyEnabled: boolean;
	unlocked: boolean;
	failCount: number;
	keyHint: string | null;
};

function setKey(body: {
	key: string;
	confirmKey: string;
	idleTimeout: number;
	idleUnit: VaultIdleUnit;
	hint?: string;
}) { ... }

function modifyKey(body: {
	oldKey: string;
	newKey: string;
	confirmNewKey: string;
	hint?: string;
}) { ... }
```

- [ ] **Step 2: HomePage forms**

1. Extend `setForm` / `modifyForm` types with optional `hint?: string`.
2. **设置密钥** form — after confirmKey:

```tsx
<Form.Item
	name="hint"
	label="密钥提示"
	extra="可选。提示会明文保存，请勿写入完整密钥。"
	rules={[{max: 64, message: "最多 64 个字符"}]}
>
	<Input placeholder="例如：宠物名+年份" maxLength={64} allowClear />
</Form.Item>
```

3. **输入密钥** modal — above key field when `status?.keyHint`:

```tsx
{status?.keyHint ? (
	<Text type="secondary" style={{display: "block", marginBottom: 12}}>
		提示：{status.keyHint}
	</Text>
) : null}
```

4. When entering manage **modify** step, prefill:

```ts
modifyForm.setFieldsValue({hint: status?.keyHint ?? ""});
```

(on `setManageStep("modify")` button click)

5. `handleModifyKey` pass `hint: values.hint ?? ""` (always send to allow clear).

6. `handleSetKey` already spreads form values — ensure `hint` included (trim optional client-side; server trims).

- [ ] **Step 3: Manual smoke**

```bash
npm run dev
```

- 设置密钥带提示 → 锁定后点「输入密钥」可见提示  
- 修改密钥清空提示 → 解锁页不再显示  
- 重置后无提示  

- [ ] **Step 4: Commit only if user requested**

---

## Spec coverage checklist

| Spec item | Task |
|-----------|------|
| `app_config.user_key_hint` | Task 1 |
| max 64, trim | Task 1 |
| status `keyHint` | Task 1 |
| set/modify/reset/wipe | Task 1 |
| Home UI set/unlock/modify | Task 2 |
| Security extra copy | Task 2 |
