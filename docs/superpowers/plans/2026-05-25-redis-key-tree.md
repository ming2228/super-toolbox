# Redis Key 树形浏览 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add colon-delimiter (configurable per connection) tree navigation for Redis keys, with breadcrumb prefix scanning, tree as primary view, and flat list as secondary view scoped to current pattern.

**Architecture:** Pure frontend tree built from paginated SCAN results; clicking a folder updates `pathSegments` and derived glob `pattern`, then reuses existing `scanKeys` API. Optional `keyDelimiter` persisted in configs only when not default `:`. Shared tree utilities in `client/src/utils/redisKeyTree.ts` with Node tests importing that module.

**Tech Stack:** React 19, Ant Design 6 (`Tree`, `Breadcrumb`), Fastify configStore, existing ioredis SCAN, Node `node:test` + tsx.

**Spec:** `docs/superpowers/specs/2026-05-25-redis-key-tree-design.md`

---

## File Map

| File | Responsibility |
|------|----------------|
| `client/src/utils/redisKeyTree.ts` | Delimiter resolve, glob escape, pattern ↔ path, tree build |
| `server/tests/redisKeyTree.test.ts` | Unit tests for tree util |
| `server/src/types/config.d.ts` | Optional `keyDelimiter` on connection types |
| `server/src/utils/configStore.ts` | Persist omit-default delimiter |
| `client/src/types/Redis.d.ts` | Mirror connection types |
| `client/src/pages/RedisPage.tsx` | Breadcrumb, tree, viewMode, navigation state |
| `client/src/App.css` | Tree/breadcrumb layout in keys panel |

---

### Task 1: Tree utility module (TDD)

**Files:**
- Create: `client/src/utils/redisKeyTree.ts`
- Create: `server/tests/redisKeyTree.test.ts`

- [ ] **Step 1: Write failing tests**

Create `server/tests/redisKeyTree.test.ts`:

```typescript
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	resolveDelimiter,
	escapeGlobSegment,
	buildPatternFromPath,
	buildKeyTree,
	isCustomPattern,
	type KeyTreeNode
} from "../../client/src/utils/redisKeyTree.ts";

describe("resolveDelimiter", () => {
	it("defaults to colon when undefined", () => {
		assert.equal(resolveDelimiter(undefined), ":");
	});
	it("uses stored delimiter", () => {
		assert.equal(resolveDelimiter("/"), "/");
	});
});

describe("escapeGlobSegment", () => {
	it("escapes glob metacharacters", () => {
		assert.equal(escapeGlobSegment("a*b?c[d]"), "a\\*b\\?c\\[d\\]");
	});
});

describe("buildPatternFromPath", () => {
	it("root is star", () => {
		assert.equal(buildPatternFromPath([], ":"), "*");
	});
	it("one segment", () => {
		assert.equal(buildPatternFromPath(["user"], ":"), "user:*");
	});
	it("nested segments", () => {
		assert.equal(buildPatternFromPath(["user", "1001"], ":"), "user:1001:*");
	});
	it("custom delimiter", () => {
		assert.equal(buildPatternFromPath(["cfg", "app"], "/"), "cfg/app/*");
	});
});

describe("buildKeyTree", () => {
	it("puts keys without delimiter as root leaves", () => {
		const nodes = buildKeyTree(["session", "cache:1"], [], ":");
		assert.deepEqual(nodes, [
			{type: "leaf", key: "session"},
			{type: "folder", name: "cache", childCount: 1}
		]);
	});

	it("groups by first segment under path", () => {
		const nodes = buildKeyTree(
			["user:1001:profile", "user:1001:settings", "user:1002:name"],
			["user"],
			":"
		);
		const folders = nodes.filter((n): n is Extract<KeyTreeNode, {type: "folder"}> => n.type === "folder");
		assert.equal(folders.length, 2);
		assert.equal(folders.find(f => f.name === "1001")?.childCount, 2);
		assert.equal(folders.find(f => f.name === "1002")?.childCount, 1);
		assert.equal(nodes.filter(n => n.type === "leaf").length, 0);
	});

	it("leaf is remainder without delimiter at current level", () => {
		const nodes = buildKeyTree(["user:meta", "user:1:a"], ["user"], ":");
		const leaf = nodes.find(n => n.type === "leaf");
		assert.equal(leaf?.key, "user:meta");
	});

	it("shows folder and leaf with same name at root", () => {
		const nodes = buildKeyTree(["user", "user:1"], [], ":");
		assert.equal(nodes.length, 2);
		assert.deepEqual(nodes.find(n => n.type === "leaf"), {type: "leaf", key: "user"});
		assert.deepEqual(nodes.find(n => n.type === "folder"), {type: "folder", name: "user", childCount: 1});
	});
});

describe("isCustomPattern", () => {
	it("detects manual pattern", () => {
		assert.equal(isCustomPattern("user:*", ["user"], ":"), false);
		assert.equal(isCustomPattern("user:1001", ["user"], ":"), true);
	});
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- server/tests/redisKeyTree.test.ts`  
Expected: FAIL — module `redisKeyTree.ts` not found

- [ ] **Step 3: Implement `client/src/utils/redisKeyTree.ts`**

```typescript
export type KeyTreeNode =
	| {type: "folder"; name: string; childCount: number}
	| {type: "leaf"; key: string};

const GLOB_ESCAPE_RE = /[*?[\]\\]/g;

export function resolveDelimiter(value?: string): string {
	const d = value?.trim();
	return d || ":";
}

export function escapeGlobSegment(segment: string): string {
	return segment.replace(GLOB_ESCAPE_RE, "\\$&");
}

export function buildPrefix(pathSegments: string[], delimiter: string): string {
	if (pathSegments.length === 0) return "";
	return pathSegments.join(delimiter) + delimiter;
}

export function buildPatternFromPath(pathSegments: string[], delimiter: string): string {
	if (pathSegments.length === 0) return "*";
	const escaped = pathSegments.map(escapeGlobSegment).join(delimiter);
	return `${escaped}${delimiter}*`;
}

export function isCustomPattern(pattern: string, pathSegments: string[], delimiter: string): boolean {
	const normalized = pattern.trim() || "*";
	return normalized !== buildPatternFromPath(pathSegments, delimiter);
}

export function buildKeyTree(
	keys: string[],
	pathSegments: string[],
	delimiter: string
): KeyTreeNode[] {
	const prefix = buildPrefix(pathSegments, delimiter);
	const folderCounts = new Map<string, number>();
	const folderNames = new Set<string>();
	const leaves: string[] = [];

	for (const key of keys) {
		if (prefix && !key.startsWith(prefix)) continue;
		const relative = prefix ? key.slice(prefix.length) : key;
		if (!relative) continue;

		const sepIndex = relative.indexOf(delimiter);
		if (sepIndex >= 0) {
			const folderName = relative.slice(0, sepIndex);
			if (!folderName) continue;
			folderNames.add(folderName);
			folderCounts.set(folderName, (folderCounts.get(folderName) ?? 0) + 1);
		} else {
			leaves.push(key);
		}
	}

	const nodes: KeyTreeNode[] = [];
	for (const key of leaves.sort((a, b) => a.localeCompare(b))) {
		nodes.push({type: "leaf", key});
	}
	for (const name of [...folderNames].sort((a, b) => a.localeCompare(b))) {
		nodes.push({type: "folder", name, childCount: folderCounts.get(name) ?? 0});
	}
	return nodes;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- server/tests/redisKeyTree.test.ts`  
Expected: PASS (all tests)

- [ ] **Step 5: Commit**

```bash
git add client/src/utils/redisKeyTree.ts server/tests/redisKeyTree.test.ts
git commit -m "feat(redis): add key tree utility with tests"
```

---

### Task 2: Connection `keyDelimiter` persistence

**Files:**
- Modify: `server/src/types/config.d.ts`
- Modify: `server/src/utils/configStore.ts`
- Modify: `client/src/types/Redis.d.ts`
- Test: `server/tests/configStore.test.ts`

- [ ] **Step 1: Extend types**

In `server/src/types/config.d.ts`, add to `RedisConnectionStored`, `RedisConnectionPublic`, and `RedisConnectionInput`:

```typescript
keyDelimiter?: string;
```

In `client/src/types/Redis.d.ts`, add to `Connection` and `ConnectionInput`:

```typescript
keyDelimiter?: string;
```

- [ ] **Step 2: Write failing configStore test**

Add to `server/tests/configStore.test.ts`:

```typescript
it("omits keyDelimiter when colon default", async () => {
	const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
	const conn = createRedisConnection({
		name: "delim-default",
		host: "127.0.0.1",
		port: 6379,
		keyDelimiter: ":"
	});
	const listed = listRedisConnections().find(c => c.id === conn.id);
	assert.equal(listed?.keyDelimiter, undefined);
});

it("stores non-default keyDelimiter", async () => {
	const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
	const conn = createRedisConnection({
		name: "delim-slash",
		host: "127.0.0.1",
		port: 6379,
		keyDelimiter: "/"
	});
	const listed = listRedisConnections().find(c => c.id === conn.id);
	assert.equal(listed?.keyDelimiter, "/");
});
```

- [ ] **Step 3: Run test to verify fail**

Run: `npm test -- server/tests/configStore.test.ts`  
Expected: FAIL — `keyDelimiter` not stored/filtered

- [ ] **Step 4: Implement configStore normalization**

In `configStore.ts`, add helper:

```typescript
function normalizeKeyDelimiter(input?: string): string | undefined {
	const d = input?.trim();
	if (!d || d === ":") return undefined;
	if (d.length > 4) throw new Error("Key 分隔符长度不能超过 4");
	return d;
}
```

In `createRedisConnection` stored object:

```typescript
keyDelimiter: normalizeKeyDelimiter(input.keyDelimiter),
```

In `updateRedisConnection`:

```typescript
const next = normalizeKeyDelimiter(input.keyDelimiter);
if (next) prev.keyDelimiter = next;
else delete prev.keyDelimiter;
```

In `toPublic`:

```typescript
keyDelimiter: conn.keyDelimiter,
```

- [ ] **Step 5: Run configStore tests**

Run: `npm test -- server/tests/configStore.test.ts`  
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add server/src/types/config.d.ts server/src/utils/configStore.ts client/src/types/Redis.d.ts server/tests/configStore.test.ts
git commit -m "feat(redis): persist keyDelimiter only when non-default"
```

---

### Task 3: Connection form — delimiter field

**Files:**
- Modify: `client/src/pages/RedisPage.tsx` (conn modal section only)

- [ ] **Step 1: Add form field and save normalization**

Import `resolveDelimiter` is not needed in form; use plain default.

Update `openConnModal`:

```typescript
connForm.setFieldsValue(conn ? {
	name: conn.name,
	host: conn.host,
	port: conn.port,
	db: conn.db,
	username: conn.username,
	tls: conn.tls,
	password: "",
	keyDelimiter: conn.keyDelimiter ?? ":"
} : {
	name: "",
	host: "127.0.0.1",
	port: 6379,
	db: 0,
	username: "",
	tls: false,
	keyDelimiter: ":"
});
```

Before `createConnection` / `updateConnection` in `saveConnection`:

```typescript
const payload = {...values};
if ((payload.keyDelimiter ?? ":").trim() === ":") {
	delete payload.keyDelimiter;
} else {
	payload.keyDelimiter = payload.keyDelimiter!.trim();
}
```

Use `payload` in API calls instead of `values`.

Add form item after TLS:

```tsx
<Form.Item
	name="keyDelimiter"
	label="Key 分隔符"
	rules={[
		{required: true},
		{max: 4, message: "最多 4 个字符"},
		{whitespace: true, message: "不能为空"}
	]}
	extra="用于树形浏览分组，默认 : ；仅非默认值会保存"
>
	<Input placeholder=":" maxLength={4} />
</Form.Item>
```

- [ ] **Step 2: Manual check**

Run: `npm run dev`  
Create connection with default `:`, save, reopen edit — field shows `:`, configs.json has no `keyDelimiter`.  
Change to `/`, save — configs.json contains `"keyDelimiter": "/"`.

- [ ] **Step 3: Commit**

```bash
git add client/src/pages/RedisPage.tsx
git commit -m "feat(redis): connection form for key delimiter"
```

---

### Task 4: RedisPage navigation state

**Files:**
- Modify: `client/src/pages/RedisPage.tsx`

- [ ] **Step 1: Add imports and state**

```typescript
import {Breadcrumb, Tree} from "antd";
import {FolderOutlined, FileOutlined} from "@ant-design/icons";
import {
	buildKeyTree,
	buildPatternFromPath,
	isCustomPattern,
	resolveDelimiter,
	type KeyTreeNode
} from "../utils/redisKeyTree.ts";

type KeysViewMode = "tree" | "flat";
```

Add state near other keys state:

```typescript
const [keysViewMode, setKeysViewMode] = useState<KeysViewMode>("tree");
const [pathSegments, setPathSegments] = useState<string[]>([]);
const [patternCustom, setPatternCustom] = useState(false);
```

Add helper to get active connection delimiter:

```typescript
const activeConn = connections.find(c => c.id === activeId);
const keyDelimiter = resolveDelimiter(activeConn?.keyDelimiter);
```

- [ ] **Step 2: Reset on connection switch**

In `useEffect` when `activeId` changes (or extend existing reset logic around line 300):

```typescript
setPathSegments([]);
setPattern("*");
setPatternCustom(false);
setKeysViewMode("tree");
setSelectedKey("");
setKeyDetail(null);
```

- [ ] **Step 3: Navigation helpers**

```typescript
const navigateToPath = useCallback((segments: string[]) => {
	const nextPattern = buildPatternFromPath(segments, keyDelimiter);
	setPathSegments(segments);
	setPattern(nextPattern);
	setPatternCustom(false);
	setKeysViewMode("tree");
	runScan(true);
}, [keyDelimiter, runScan]);

const enterFolder = useCallback((name: string) => {
	navigateToPath([...pathSegments, name]);
}, [pathSegments, navigateToPath]);

const onScanClick = useCallback(() => {
	setPatternCustom(isCustomPattern(pattern, pathSegments, keyDelimiter));
	runScan(true);
}, [pattern, pathSegments, keyDelimiter, runScan]);
```

Wire scan button: `onClick={() => onScanClick()}` and `onPressEnter={() => onScanClick()}`.

- [ ] **Step 4: Commit**

```bash
git add client/src/pages/RedisPage.tsx
git commit -m "feat(redis): tree navigation state and path helpers"
```

---

### Task 5: Keys panel UI — breadcrumb + tree

**Files:**
- Modify: `client/src/pages/RedisPage.tsx`
- Modify: `client/src/App.css`

- [ ] **Step 1: Build tree data memo**

Inside component:

```typescript
const treeNodes = useMemo(
	() => buildKeyTree(keys, pathSegments, keyDelimiter),
	[keys, pathSegments, keyDelimiter]
);

const antTreeData = useMemo(
	() => treeNodes.map((node, index) => {
		if (node.type === "folder") {
			return {
				key: `folder:${node.name}`,
				title: `${node.name} (${node.childCount})`,
				icon: <FolderOutlined />,
				isLeaf: false
			};
		}
		return {
			key: `leaf:${node.key}`,
			title: <RedisKeyLabel value={node.key} />,
			icon: <FileOutlined />,
			isLeaf: true
		};
	}),
	[treeNodes]
);
```

- [ ] **Step 2: Replace keys list block with breadcrumb + tree**

Above pattern input, add breadcrumb:

```tsx
<Breadcrumb
	style={{marginBottom: 8}}
	items={[
		{
			title: <a onClick={(e) => { e.preventDefault(); navigateToPath([]); }}>全部</a>
		},
		...pathSegments.map((seg, i) => ({
			title: (
				<a onClick={(e) => { e.preventDefault(); navigateToPath(pathSegments.slice(0, i + 1)); }}>
					{seg}
				</a>
			)
		})),
		...(patternCustom ? [{title: "自定义"}] : [])
	]}
/>
```

Below 「新建 Key」 button, conditional render:

```tsx
{keysViewMode === "tree" ? (
	<Tree
		treeData={antTreeData}
		showIcon
		blockNode
		selectedKeys={selectedKey ? [`leaf:${selectedKey}`] : []}
		onSelect={(_, info) => {
			const key = String(info.node.key);
			if (key.startsWith("folder:")) {
				enterFolder(key.slice("folder:".length));
				return;
			}
			if (key.startsWith("leaf:")) {
				loadDetail(key.slice("leaf:".length));
			}
		}}
	/>
) : (
	/* existing flat List + scroll loading */
)}
```

Add toggle buttons in header area:

```tsx
<Space style={{marginBottom: 8}}>
	{keysViewMode === "tree" ? (
		<Button size="small" onClick={() => setKeysViewMode("flat")}>显示全部 key</Button>
	) : (
		<Button size="small" onClick={() => setKeysViewMode("tree")}>返回树形</Button>
	)}
</Space>
```

- [ ] **Step 3: CSS**

In `App.css`:

```css
.redis-keys-breadcrumb {
  margin-bottom: 8px;
  font-size: 12px;
}

.redis-keys-tree {
  font-size: 13px;
}

.redis-keys-tree .ant-tree-node-content-wrapper {
  min-width: 0;
}
```

Apply classNames on Breadcrumb and Tree.

- [ ] **Step 4: Manual test**

1. Connect with keys `user:1`, `user:2`, `session`  
2. Root tree shows folder `user` and leaf `session`  
3. Click `user` → breadcrumb `全部 > user`, pattern `user:*`  
4. Click breadcrumb `全部` → back to `*`  
5. 「显示全部 key」 shows flat list of current pattern only  

- [ ] **Step 5: Commit**

```bash
git add client/src/pages/RedisPage.tsx client/src/App.css
git commit -m "feat(redis): breadcrumb and tree view for keys panel"
```

---

### Task 6: Polish and regression

**Files:**
- Modify: `client/src/pages/RedisPage.tsx` (edge cases)

- [ ] **Step 1: Empty states**

When `treeNodes.length === 0` and not loading, show:

```tsx
<Text type="secondary">无匹配 Key，可调整搜索或返回上级</Text>
```

When at custom pattern, breadcrumb already shows 「自定义」.

- [ ] **Step 2: Run full test suite**

Run: `npm test`  
Expected: all tests PASS including `redisKeyTree.test.ts` and `configStore.test.ts`

- [ ] **Step 3: Update spec status (optional)**

In `docs/superpowers/specs/2026-05-25-redis-key-tree-design.md`, set status to **已实现** if feature complete.

- [ ] **Step 4: Commit**

```bash
git add client/src/pages/RedisPage.tsx docs/superpowers/specs/2026-05-25-redis-key-tree-design.md
git commit -m "feat(redis): key tree empty states and spec status"
```

---

## Spec Coverage Checklist

| Spec requirement | Task |
|------------------|------|
| Tree primary, flat secondary | Task 5 |
| Folder click → prefix SCAN | Task 4, 5 |
| Breadcrumb navigation | Task 5 |
| Root leaves without delimiter | Task 1 |
| Delimiter default `:` not stored | Task 2, 3 |
| Flat list scoped to pattern | Task 5 (same `keys` + `pattern`) |
| Glob escape in pattern | Task 1 |
| Custom pattern indicator | Task 4, 5 |
| Connection switch reset | Task 4 |
| configStore + types | Task 2 |
| Unit tests | Task 1, 2 |

## Manual Test Plan

- [ ] Root tree with mixed `session` and `user:*` keys  
- [ ] Enter folder, verify SCAN pattern and breadcrumb  
- [ ] Breadcrumb jump to ancestor  
- [ ] 「显示全部 key」 / 「返回树形」  
- [ ] Manual pattern `user:1001` → 「自定义」 label  
- [ ] Connection delimiter `/` tree grouping  
- [ ] Long key tooltip still works on leaf titles  

---

## Plan Self-Review Notes

- All spec items mapped to tasks; no TBD steps.
- `buildKeyTree` leaf at nested path uses full key string for `loadDetail` — covered in tests.
- Tests import from `client/src/utils` — matches existing project pattern (`redisFormat` tests live server-side).
- No backend SCAN changes — YAGNI aligned with spec.
