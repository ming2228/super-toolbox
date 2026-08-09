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
2. **璁剧疆瀵嗛挜** form 鈥?after confirmKey:

```tsx
<Form.Item
	name="hint"
	label="瀵嗛挜鎻愮ず"
	extra="鍙€夈€傛彁绀轰細鏄庢枃淇濆瓨锛岃鍕垮啓鍏ュ畬鏁村瘑閽ャ€?
	rules={[{max: 64, message: "鏈€澶?64 涓瓧绗?}]}
>
	<Input placeholder="渚嬪锛氬疇鐗╁悕+骞翠唤" maxLength={64} allowClear />
</Form.Item>
```

3. **杈撳叆瀵嗛挜** modal 鈥?above key field when `status?.keyHint`:

```tsx
{status?.keyHint ? (
	<Text type="secondary" style={{display: "block", marginBottom: 12}}>
		鎻愮ず锛歿status.keyHint}
	</Text>
) : null}
```

4. When entering manage **modify** step, prefill:

```ts
modifyForm.setFieldsValue({hint: status?.keyHint ?? ""});
```

(on `setManageStep("modify")` button click)

5. `handleModifyKey` pass `hint: values.hint ?? ""` (always send to allow clear).

6. `handleSetKey` already spreads form values 鈥?ensure `hint` included (trim optional client-side; server trims).

- [ ] **Step 3: Manual smoke**

```bash
npm run dev
```

- 璁剧疆瀵嗛挜甯︽彁绀?鈫?閿佸畾鍚庣偣銆岃緭鍏ュ瘑閽ャ€嶅彲瑙佹彁绀? 
- 淇敼瀵嗛挜娓呯┖鎻愮ず 鈫?瑙ｉ攣椤典笉鍐嶆樉绀? 
- 閲嶇疆鍚庢棤鎻愮ず  

- [ ] **Step 4: Commit only if user requested**

---
