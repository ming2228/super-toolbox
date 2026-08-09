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
  - `createCosAccount(input): CosAccountPublic` 鈥?requireVaultUnlocked; require non-empty secrets on create
  - `updateCosAccount(id, input): CosAccountPublic` 鈥?empty/omitted secretId/secretKey keep old
  - `deleteCosAccount(id): void`
  - `getCosAccountSecrets(id): { secretId: string; secretKey: string; customDomain: CosCustomDomainMap }` 鈥?requireVaultUnlocked
  - `reencryptAllCosAccounts(fromKey, toKey): void`
  - `deleteAllCosAccounts(): void`

- [ ] **Step 1: Failing tests** (`SQLITE_DIR` temp pattern)

1. create + list returns name/customDomain; no secrets in public DTO  
2. user key on + locked 鈫?create throws 403  
3. getCosAccountSecrets decrypts  
4. update with `secretId: ""` / `secretKey: ""` keeps secrets; customDomain updates  
5. deleteAllCosAccounts empties table  
6. invalid customDomain JSON on write 鈫?400  

- [ ] **Step 2: RED** 鈥?`node --import tsx --test server/tests/cosAccountStore.test.ts`

- [ ] **Step 3: Add table to `initSchema`** exactly as spec 搂3

- [ ] **Step 4: Implement store** mirroring `redisAccountStore` patterns (`nextSnowflakeId`, encrypt helpers, name unique)

- [ ] **Step 5: GREEN**

- [ ] **Step 6: Commit only if user requested**

---
