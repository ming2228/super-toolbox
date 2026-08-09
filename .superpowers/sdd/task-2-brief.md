### Task 2: Vault lifecycle + cosClient helper

**Files:**
- Modify: `server/src/utils/vaultService.ts`
- Create: `server/src/utils/cosClient.ts`
- Modify: `server/tests/vaultService.test.ts`

**Interfaces:**
- `getCosClient(connectionId: string): COS` 鈥?unlock + decrypt + `new COS({ SecretId, SecretKey })`
- Optional: Map cache by connectionId; clear entry on delete/update secrets / wipe
- Vault set/modify 鈫?`reencryptAllCosAccounts`; reset/wipe 鈫?`deleteAllCosAccounts`

- [ ] **Step 1: Tests** 鈥?create cos account under device key; setUserKey+modifyUserKey; secrets still decrypt; wipe clears cos rows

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
