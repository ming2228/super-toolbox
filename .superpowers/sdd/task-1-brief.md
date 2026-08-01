### Task 1: 瀹夎 better-sqlite3 + 鏂囦欢 MD5 宸ュ叿

**Files:**
- Modify: `package.json`
- Create: `server/src/utils/fileContentHash.ts`
- Create: `server/tests/fileContentHash.test.ts`

**Interfaces:**
- Produces: `export async function md5File(absPath: string): Promise<string>` 鈥?杩斿洖灏忓啓 hex

- [ ] **Step 1: 瀹夎渚濊禆**

Run:
```bash
npm install better-sqlite3
npm install -D @types/better-sqlite3
```

Expected: `package.json` dependencies 鍚?`better-sqlite3`銆?

- [ ] **Step 2: 鍐欏け璐ユ祴璇?*

Create `server/tests/fileContentHash.test.ts`:
```typescript
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "md5-"));
});

afterEach(() => {
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("md5File", () => {
	it("hashes file contents and changes when content changes", async () => {
		const {md5File} = await import("../src/utils/fileContentHash.js");
		const f = path.join(tmp, "a.bin");
		fs.writeFileSync(f, "hello");
		const h1 = await md5File(f);
		assert.equal(h1.length, 32);
		assert.equal(h1, h1.toLowerCase());
		fs.writeFileSync(f, "hello!");
		const h2 = await md5File(f);
		assert.notEqual(h1, h2);
	});
});
```

- [ ] **Step 3: 璺戞祴璇曠‘璁ゅけ璐?*

Run: `node --import tsx --test server/tests/fileContentHash.test.ts`  
Expected: FAIL锛堟ā鍧椾笉瀛樺湪锛?

- [ ] **Step 4: 瀹炵幇 md5File**

Create `server/src/utils/fileContentHash.ts`:
```typescript
import crypto from "crypto";
import fs from "fs";

export function md5File(absPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("md5");
		const stream = fs.createReadStream(absPath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}
```

- [ ] **Step 5: 璺戞祴璇曠‘璁ら€氳繃**

Run: `node --import tsx --test server/tests/fileContentHash.test.ts`  
Expected: PASS

- [ ] **Step 6: Commit**锛堜粎褰撶敤鎴疯姹傛彁浜ゆ椂鎵ц锛?

```bash
git add package.json package-lock.json server/src/utils/fileContentHash.ts server/tests/fileContentHash.test.ts
git commit -m "$(cat <<'EOF'
feat(lan-share): add file MD5 helper and better-sqlite3

EOF
)"
```

---
