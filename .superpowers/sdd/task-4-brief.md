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

