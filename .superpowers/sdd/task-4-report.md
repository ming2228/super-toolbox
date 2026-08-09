# Task 4 Report: Client HTTP + two-column TencentCosPage

**Date:** 2026-08-09  
**Status:** Complete

## Changes

### `client/src/http/tencentCos.ts`
- Added `listConnections`, `createConnection`, `updateConnection`, `deleteConnection`
- All COS ops require `connectionId` (JSON body; upload multipart field)
- Added `delete` helper on `defaultInstance.ts` for REST DELETE

### `client/src/types/TencentCos.d.ts`
- Added `CosConnection`, `CosConnectionInput`, `CosCustomDomainMap`

### `client/src/pages/TencentCosPage.tsx`
- Two-column layout aligned with `RedisPage` (left connections, right COS browser)
- Connection modal: name, SecretId, SecretKey, customDomain JSON textarea
- `VaultUnlockModal` + `withVaultUnlock` for connection mutations and COS API calls
- localStorage keys scoped by `connectionId`:
  - `t_cos_${connectionId}_breadcrumb`
  - `t_cos_${connectionId}_delete_locked`
  - `t_cos_${connectionId}_${bucket}_selected_domain`

## TypeScript

```bash
cd client && npx tsc -b --pretty false
```

- COS-related: **pass**
- Pre-existing only: `PlyrPlayer.tsx` (2 errors, ignored per brief)

## Manual smoke checklist

| Step | Expected | Verified |
|------|----------|----------|
| List connections (no vault) | GET `/tencentCos/connections` 200 | Not run (no server/credentials in CI) |
| Create connection (vault) | Modal → POST → appears in left list | Not run |
| Select connection → list buckets | POST `/getService` with `connectionId` | Not run |
| Browse folders / breadcrumb | `fileList` + per-connection breadcrumb cache | Not run |
| Upload file | multipart includes `connectionId` | Not run |

## Notes

- Old global localStorage keys (`t_cos_breadcrumb_cache`, `{bucket}_t_cos_selected_domain`) are not migrated; new keys used per connection.
- Right panel shows empty state until a connection is selected.
- Switching connection resets browse state and reloads buckets (vault-gated).
- Fixed create-folder Modal Enter key to use `withVaultUnlock(handleCreateFolder)` (was bypassing vault unlock).
