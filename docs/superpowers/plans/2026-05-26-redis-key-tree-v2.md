# Redis Key 树形浏览 v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace v1 Redis key navigation with inline-expanding tree, per-level paginated `scan-tree` API (100 display slots, folders count as 1), filter input without breadcrumb/flat toggle.

**Architecture:** New `redisKeyTreeScan.ts` loops Redis SCAN, aggregates keys into folder/leaf display nodes per layer, returns cursor/hasMore. Frontend `RedisPage` uses Ant Design `Tree` with `loadData`, append-only "加载更多" nodes, filter box decoupled from expand path.

**Tech Stack:** Fastify, ioredis SCAN, Node `node:test` + tsx, React 19, Ant Design 6 Tree.

**Spec:** `docs/superpowers/specs/2026-05-26-redis-key-tree-v2-design.md`

---

## File Map

| File | Action | Responsibility |
|------|--------|----------------|
| `server/src/utils/redisKeyTreeScan.ts` | Create | Layer aggregation, glob match, SCAN loop |
| `server/tests/redisKeyTreeScan.test.ts` | Create | Pure aggregation tests |
| `server/src/utils/redisService.ts` | Modify | Export `scanKeyTree(connectionId, body)` wrapper |
| `server/src/routes/redis.ts` | Modify | `POST .../keys/scan-tree` |
| `client/src/types/Redis.d.ts` | Modify | `ScanTreeNode`, `ScanTreeResult`, request type |
| `client/src/http/redis.ts` | Modify | `scanKeyTree()` |
| `client/src/utils/redisKeyTree.ts` | Modify | Remove v1-only helpers; add UI key helpers |
| `client/src/utils/redisTreeUi.ts` | Create | nodes → Ant `DataNode`, load-more node |
| `client/src/pages/RedisPage.tsx` | Modify | Rewrite Keys column; delete v1 state |
| `server/tests/redisKeyTree.test.ts` | Modify | Remove tests for deleted `buildKeyTree` if removed |

---

### Task 1: Tree scan aggregation (pure logic + tests)

**Files:**
- Create: `server/src/utils/redisKeyTreeScan.ts`
- Create: `server/tests/redisKeyTreeScan.test.ts`

- [ ] **Step 1: Write failing tests**

Create `server/tests/redisKeyTreeScan.test.ts`:

```typescript
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	aggregateKeysToTreePage,
	buildLayerPrefix,
	matchRedisGlob,
	resolveScanMatchPattern
} from "../../server/src/utils/redisKeyTreeScan.ts";

describe("buildLayerPrefix", () => {
	it("root is empty", () => {
		assert.equal(buildLayerPrefix([], ":"), "");
	});
	it("nested path", () => {
		assert.equal(buildLayerPrefix(["user", "1001"], ":"), "user:1001:");
	});
});

describe("matchRedisGlob", () => {
	it("matches star pattern", () => {
		assert.equal(matchRedisGlob("user:1", "*"), true);
		assert.equal(matchRedisGlob("session", "*"), true);
	});
	it("matches contains-style pattern", () => {
		assert.equal(matchRedisGlob("my-session-key", "*session*"), true);
		assert.equal(matchRedisGlob("other", "*session*"), false);
	});
});

describe("resolveScanMatchPattern", () => {
	it("empty filter at root uses star", () => {
		assert.equal(resolveScanMatchPattern("", [], ":"), "*");
	});
	it("empty filter under prefix uses prefix star", () => {
		assert.equal(resolveScanMatchPattern("", ["user"], ":"), "user:*");
	});
	it("non-empty filter uses normalized pattern", () => {
		assert.equal(resolveScanMatchPattern("session", [], ":"), "*session*");
	});
});

describe("aggregateKeysToTreePage", () => {
	it("collapses many keys under one folder into one slot", () => {
		const keys = Array.from({length: 30}, (_, i) => `user:${i}`);
		const page = aggregateKeysToTreePage(keys, {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.equal(page.nodes.length, 1);
		assert.equal(page.nodes[0].type, "folder");
		if (page.nodes[0].type === "folder") assert.equal(page.nodes[0].name, "user");
	});

	it("stops at pageSize display slots", () => {
		const keys: string[] = [];
		for (let i = 0; i < 150; i++) keys.push(`k${i}`);
		const page = aggregateKeysToTreePage(keys, {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.equal(page.nodes.length, 100);
		assert.equal(page.hasMore, true);
		assert.equal(page.consumedKeyCount, 100);
	});

	it("folder and leaf same name at root", () => {
		const page = aggregateKeysToTreePage(["user", "user:1"], {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		const types = page.nodes.map(n => (n.type === "folder" ? `f:${n.name}` : `l:${n.key}`));
		assert.ok(types.includes("f:user"));
		assert.ok(types.includes("l:user"));
	});

	it("leaf without delimiter at nested layer", () => {
		const page = aggregateKeysToTreePage(["user:meta", "user:1:a"], {
			prefix: "user:",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.deepEqual(
			page.nodes.find(n => n.type === "leaf"),
			{type: "leaf", key: "user:meta"}
		);
	});

	it("filters by pattern and prefix", () => {
		const page = aggregateKeysToTreePage(
			["app:session:1", "app:other:1", "boot:session:2"],
			{
				prefix: "app:",
				delimiter: ":",
				pageSize: 100,
				filterPattern: "*session*"
			}
		);
		assert.equal(page.nodes.length, 1);
		assert.equal(page.nodes[0].type, "folder");
		if (page.nodes[0].type === "folder") assert.equal(page.nodes[0].name, "session");
	});
});
```

- [ ] **Step 2: Run test to verify fail**

Run: `npm test -- server/tests/redisKeyTreeScan.test.ts`  
Expected: FAIL — cannot find module

- [ ] **Step 3: Implement `server/src/utils/redisKeyTreeScan.ts`**

```typescript
import {normalizeScanPattern} from "./redisService.js";

export type ScanTreeNode =
	| {type: "folder"; name: string}
	| {type: "leaf"; key: string};

export interface ScanTreePageResult {
	nodes: ScanTreeNode[];
	hasMore: boolean;
	/** keys consumed from input batch (for tests); SCAN wrapper uses cursor separately */
	consumedKeyCount: number;
}

export interface AggregateOptions {
	prefix: string;
	delimiter: string;
	pageSize: number;
	filterPattern: string;
}

export function buildLayerPrefix(pathSegments: string[], delimiter: string): string {
	if (pathSegments.length === 0) return "";
	return pathSegments.join(delimiter) + delimiter;
}

export function escapeGlobSegment(segment: string): string {
	return segment.replace(/[*?[\]\\]/g, "\\$&");
}

/** Redis-style glob → regex (no brace expansion) */
export function matchRedisGlob(key: string, pattern: string): boolean {
	const normalized = normalizeScanPattern(pattern.trim() || "*");
	let re = "^";
	for (let i = 0; i < normalized.length; i++) {
		const c = normalized[i];
		if (c === "*") re += ".*";
		else if (c === "?") re += ".";
		else if (c === "[") {
			const end = normalized.indexOf("]", i);
			if (end < 0) re += "\\[";
			else {
				re += normalized.slice(i, end + 1);
				i = end;
			}
		} else {
			re += c.replace(/[\\^$+.|(){}]/g, "\\$&");
		}
	}
	re += "$";
	return new RegExp(re).test(key);
}

export function resolveScanMatchPattern(
	filterInput: string,
	prefixPath: string[],
	delimiter: string
): string {
	const trimmed = filterInput.trim();
	if (!trimmed) {
		const prefix = buildLayerPrefix(prefixPath, delimiter);
		return prefix ? `${prefix.replace(/([*?[\]\\])/g, "\\$1")}*` : "*";
	}
	return normalizeScanPattern(trimmed);
}

function keyPassesFilter(key: string, prefix: string, filterPattern: string): boolean {
	if (prefix && !key.startsWith(prefix)) return false;
	return matchRedisGlob(key, filterPattern);
}

/**
 * Consume keys in order; emit up to pageSize display nodes (folder names deduped per page).
 */
export function aggregateKeysToTreePage(
	keys: string[],
	options: AggregateOptions
): ScanTreePageResult {
	const {prefix, delimiter, pageSize, filterPattern} = options;
	const folderSeen = new Set<string>();
	const nodes: ScanTreeNode[] = [];
	let consumedKeyCount = 0;

	for (const key of keys) {
		if (nodes.length >= pageSize) break;
		if (!keyPassesFilter(key, prefix, filterPattern)) continue;

		const relative = prefix ? key.slice(prefix.length) : key;
		if (!relative) continue;

		consumedKeyCount++;
		const sepIndex = relative.indexOf(delimiter);
		if (sepIndex >= 0) {
			const name = relative.slice(0, sepIndex);
			if (!name || folderSeen.has(name)) continue;
			folderSeen.add(name);
			nodes.push({type: "folder", name});
		} else {
			nodes.push({type: "leaf", key});
		}
	}

	const hasMore = keys.length > consumedKeyCount || nodes.length >= pageSize;
	return {nodes: sortTreeNodes(nodes), hasMore, consumedKeyCount};
}

function sortTreeNodes(nodes: ScanTreeNode[]): ScanTreeNode[] {
	const leaves = nodes.filter((n): n is Extract<ScanTreeNode, {type: "leaf"}> => n.type === "leaf");
	const folders = nodes.filter((n): n is Extract<ScanTreeNode, {type: "folder"}> => n.type === "folder");
	leaves.sort((a, b) => a.key.localeCompare(b.key));
	folders.sort((a, b) => a.name.localeCompare(b.name));
	return [...leaves, ...folders];
}
```

Note: `hasMore` in pure batch test is approximate; SCAN wrapper sets `hasMore` from cursor !== "0".

- [ ] **Step 4: Run tests**

Run: `npm test -- server/tests/redisKeyTreeScan.test.ts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/redisKeyTreeScan.ts server/tests/redisKeyTreeScan.test.ts
git commit -m "feat(redis): tree scan aggregation with page slot logic"
```

---

### Task 2: SCAN loop + HTTP route

**Files:**
- Modify: `server/src/utils/redisKeyTreeScan.ts`
- Modify: `server/src/utils/redisService.ts`
- Modify: `server/src/routes/redis.ts`

- [ ] **Step 1: Add SCAN wrapper in `redisKeyTreeScan.ts`**

Append to same file:

```typescript
import {getRedisConnectionConfig} from "./configStore.js";
import {resolveDelimiter} from "../../client/src/utils/redisKeyTree.ts";
import type Redis from "ioredis";

export interface ScanTreeRequest {
	filterPattern?: string;
	prefixPath?: string[];
	cursor?: string;
	pageSize?: number;
}

export interface ScanTreeResponse {
	nodes: ScanTreeNode[];
	cursor: string;
	hasMore: boolean;
}

export async function scanKeyTree(
	getClient: (connectionId: string) => Promise<Redis>,
	connectionId: string,
	body: ScanTreeRequest
): Promise<ScanTreeResponse> {
	const cfg = getRedisConnectionConfig(connectionId);
	const delimiter = resolveDelimiter(cfg.keyDelimiter);
	const prefixPath = body.prefixPath ?? [];
	const prefix = buildLayerPrefix(prefixPath, delimiter);
	const filterInput = body.filterPattern ?? "";
	const matchPattern = resolveScanMatchPattern(filterInput, prefixPath, delimiter);
	const pageSize = Math.min(200, Math.max(1, body.pageSize ?? 100));

	let cursor = String(body.cursor ?? "0");
	const collected: string[] = [];
	const maxLoops = 500;

	for (let loop = 0; loop < maxLoops; loop++) {
		const client = await getClient(connectionId);
		const [nextCursor, batch] = await client.scan(cursor, "MATCH", matchPattern, "COUNT", 200);
		cursor = String(nextCursor);

		for (const key of batch) {
			if (!keyPassesFilter(key, prefix, normalizeScanPattern(filterInput.trim() || "*"))) continue;
			collected.push(key);
			const page = aggregateKeysToTreePage(collected, {
				prefix,
				delimiter,
				pageSize,
				filterPattern: normalizeScanPattern(filterInput.trim() || "*")
			});
			if (page.nodes.length >= pageSize) {
				return {nodes: page.nodes, cursor, hasMore: true};
			}
		}

		if (cursor === "0") break;
	}

	const finalPage = aggregateKeysToTreePage(collected, {
		prefix,
		delimiter,
		pageSize,
		filterPattern: normalizeScanPattern(filterInput.trim() || "*")
	});

	return {
		nodes: finalPage.nodes,
		cursor: "0",
		hasMore: false
	};
}
```

**Important:** Avoid importing from `client/` in server — move `resolveDelimiter` + `escapeGlobSegment` to `server/src/utils/redisKeyTreeScan.ts` (or shared `server/src/utils/keyDelimiter.ts`) and re-export for client. Update Task 1 file to define `resolveDelimiter` locally on server; client `redisKeyTree.ts` keeps its own copy or imports via duplicate minimal helper.

**Revised:** Add `server/src/utils/keyDelimiter.ts` with `resolveDelimiter` only; both server and client import. Simpler for plan: duplicate `resolveDelimiter` in `redisKeyTreeScan.ts` (3 lines) to avoid cross-boundary import.

```typescript
function resolveDelimiter(value?: string): string {
	const d = value?.trim();
	return d || ":";
}
```

Remove client import from server file.

- [ ] **Step 2: Export from redisService**

In `redisService.ts`:

```typescript
import {scanKeyTree as scanKeyTreeImpl, type ScanTreeRequest, type ScanTreeResponse} from "./redisKeyTreeScan.js";

export type {ScanTreeRequest, ScanTreeResponse};

export function scanKeyTree(connectionId: string, body: ScanTreeRequest): Promise<ScanTreeResponse> {
	return scanKeyTreeImpl(getClient, connectionId, body);
}
```

- [ ] **Step 3: Register route**

In `redis.ts` after `/keys/scan`:

```typescript
	fastify.post("/connections/:id/keys/scan-tree", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const body = request.body as redisService.ScanTreeRequest;
			return Result.ok(await redisService.scanKeyTree(id, body));
		} catch (e) {
			return handleError(e);
		}
	});
```

- [ ] **Step 4: Manual smoke**

Run server, `curl -X POST http://localhost:3000/redis/connections/<id>/keys/scan-tree -H 'Content-Type: application/json' -d '{"pageSize":10}'` with unlock headers — expect `nodes` array.

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/redisKeyTreeScan.ts server/src/utils/redisService.ts server/src/routes/redis.ts
git commit -m "feat(redis): scan-tree API with per-layer pagination"
```

---

### Task 3: Client API + tree UI helpers

**Files:**
- Modify: `client/src/types/Redis.d.ts`
- Modify: `client/src/http/redis.ts`
- Create: `client/src/utils/redisTreeUi.ts`
- Modify: `client/src/utils/redisKeyTree.ts`

- [ ] **Step 1: Types**

In `Redis.d.ts`:

```typescript
	type ScanTreeNode =
		| {type: "folder"; name: string}
		| {type: "leaf"; key: string};

	interface ScanTreeResult {
		nodes: ScanTreeNode[];
		cursor: string;
		hasMore: boolean;
	}
```

- [ ] **Step 2: HTTP**

In `redis.ts`:

```typescript
function scanKeyTree(
	connectionId: string,
	body: {filterPattern?: string; prefixPath?: string[]; cursor?: string; pageSize?: number}
) {
	return defaultInstance.post<RedisTool.ScanTreeResult>(
		BASE_URL + "/connections/" + connectionId + "/keys/scan-tree",
		body,
		{headers: authHeaders()}
	);
}
```

Export in default export object.

- [ ] **Step 3: Create `redisTreeUi.ts`**

```typescript
import type {DataNode} from "antd/es/tree";
import type {ScanTreeNode} from "../types/Redis.d.ts";

export const LOAD_MORE_KEY_PREFIX = "load-more:";

export function folderNodeKey(prefixPath: string[], name: string): string {
	return `folder:${prefixPath.join("/")}/${name}`;
}

export function parseFolderNodeKey(key: string): {prefixPath: string[]; name: string} | null {
	if (!key.startsWith("folder:")) return null;
	const rest = key.slice("folder:".length);
	const slash = rest.lastIndexOf("/");
	if (slash < 0) return {prefixPath: [], name: rest};
	return {
		prefixPath: rest.slice(0, slash).split("/").filter(Boolean),
		name: rest.slice(slash + 1)
	};
}

export function scanNodesToDataNodes(
	nodes: ScanTreeNode[],
	prefixPath: string[],
	options: {hasMore: boolean; loadMoreKey?: string}
): DataNode[] {
	const children: DataNode[] = nodes.map((n) => {
		if (n.type === "folder") {
			const path = [...prefixPath, n.name];
			return {
				key: folderNodeKey(prefixPath, n.name),
				title: n.name,
				isLeaf: false
			};
		}
		return {
			key: `leaf:${n.key}`,
			title: n.key,
			isLeaf: true
		};
	});
	if (options.hasMore && options.loadMoreKey) {
		children.push({
			key: options.loadMoreKey,
			title: "加载更多",
			isLeaf: true,
			selectable: false,
			disabled: false
		});
	}
	return children;
}
```

- [ ] **Step 4: Trim `redisKeyTree.ts`**

Remove: `buildKeyTree`, `buildPatternFromPath`, `isCustomPattern`, `KeyTreeNode` with `childCount`.  
Keep: `resolveDelimiter`, `escapeGlobSegment`, `buildPrefix` (rename from buildLayerPrefix if useful on client).

Update `server/tests/redisKeyTree.test.ts` — delete `buildKeyTree` / `buildPatternFromPath` / `isCustomPattern` describe blocks; keep delimiter/escape tests.

- [ ] **Step 5: Commit**

```bash
git add client/src/types/Redis.d.ts client/src/http/redis.ts client/src/utils/redisTreeUi.ts client/src/utils/redisKeyTree.ts server/tests/redisKeyTree.test.ts
git commit -m "feat(redis): client scan-tree API and tree UI helpers"
```

---

### Task 4: Rewrite RedisPage Keys column

**Files:**
- Modify: `client/src/pages/RedisPage.tsx`

- [ ] **Step 1: Remove v1 state and UI**

Delete state and callbacks:

- `pathSegments`, `patternCustom`, `keysViewMode`
- `keys`, `cursor`, `hasMore` (global flat list)
- `keysScrollRef`, `handleKeysScroll`, `loadMoreKeys` scroll effect
- `navigateToPath`, `enterFolder`, `onScanClick`, `treeNodes`, `antTreeData` (old)
- `runScan` / `scanKeys` usage in Keys column
- JSX: `Breadcrumb`, glob hint `Text`, flat/tree toggle, flat `List`

Keep: `pattern` state renamed to `filterInput` (string, default `""`).

- [ ] **Step 2: Add tree state**

```typescript
import {scanNodesToDataNodes, folderNodeKey, parseFolderNodeKey, LOAD_MORE_KEY_PREFIX} from "../utils/redisTreeUi.ts";

type TreeMeta = {cursor: string; hasMore: boolean; loading?: boolean};

const [filterInput, setFilterInput] = useState("");
const [treeData, setTreeData] = useState<DataNode[]>([]);
const [rootMeta, setRootMeta] = useState<TreeMeta>({cursor: "0", hasMore: false});
const [treeLoading, setTreeLoading] = useState(false);
const treeMetaRef = useRef<Map<string, TreeMeta>>(new Map());
```

- [ ] **Step 3: `fetchTreePage` helper**

```typescript
const fetchTreePage = useCallback(async (opts: {
	prefixPath: string[];
	cursor?: string;
	append?: boolean;
	parentNodeKey?: string | null;
}) => {
	if (!activeId) return;
	const isRoot = opts.prefixPath.length === 0 && !opts.parentNodeKey;
	if (isRoot) setTreeLoading(true);
	else treeMetaRef.current.set(opts.parentNodeKey!, {...treeMetaRef.current.get(opts.parentNodeKey!)!, loading: true});

	const res = await redis.scanKeyTree(activeId, {
		filterPattern: filterInput,
		prefixPath: opts.prefixPath,
		cursor: opts.cursor ?? "0",
		pageSize: 100
	});

	if (res.code !== 200 || !res.result) {
		message.error(res.message);
		return;
	}

	const loadMoreKey = opts.parentNodeKey
		? `${LOAD_MORE_KEY_PREFIX}${opts.parentNodeKey}`
		: `${LOAD_MORE_KEY_PREFIX}root`;

	const newChildren = scanNodesToDataNodes(res.result.nodes, opts.prefixPath, {
		hasMore: res.result.hasMore,
		loadMoreKey: res.result.hasMore ? loadMoreKey : undefined
	});

	if (isRoot) {
		if (opts.append) {
			setTreeData((prev) => mergeAppendChildren(prev, newChildren, loadMoreKey));
		} else {
			setTreeData(newChildren);
		}
		setRootMeta({cursor: res.result.cursor, hasMore: res.result.hasMore});
	} else {
		setTreeData((prev) => updateNodeChildren(prev, opts.parentNodeKey!, newChildren, opts.append, loadMoreKey));
		treeMetaRef.current.set(opts.parentNodeKey!, {cursor: res.result.cursor, hasMore: res.result.hasMore});
	}

	if (isRoot) setTreeLoading(false);
}, [activeId, filterInput]);
```

Implement `mergeAppendChildren` / `updateNodeChildren` utilities inline or in `redisTreeUi.ts` — strip prior load-more node before append.

- [ ] **Step 4: Root load + filter refresh**

```typescript
const reloadRootTree = useCallback(() => {
	treeMetaRef.current.clear();
	void fetchTreePage({prefixPath: [], cursor: "0", append: false, parentNodeKey: null});
}, [fetchTreePage]);
```

On connection switch `useEffect`: `setFilterInput("")`, `reloadRootTree()`.

Filter UI:

```tsx
<Space.Compact style={{width: "100%", marginBottom: 8}}>
	<Input
		placeholder="过滤 key，留空显示全部"
		value={filterInput}
		onChange={(e) => setFilterInput(e.target.value)}
		onPressEnter={() => reloadRootTree()}
	/>
	<Button icon={<ReloadOutlined />} loading={treeLoading} onClick={() => reloadRootTree()} />
</Space.Compact>
```

- [ ] **Step 5: Tree with loadData + onSelect**

```tsx
<Tree
	className="redis-keys-tree"
	treeData={treeData}
	showIcon
	blockNode
	loadData={async (node) => {
		const parsed = parseFolderNodeKey(String(node.key));
		if (!parsed) return;
		const nodeKey = String(node.key);
		if (node.children?.length && node.children.length > 0) return;
		const path = [...parsed.prefixPath, parsed.name];
		await fetchTreePage({prefixPath: path, cursor: "0", parentNodeKey: nodeKey});
	}}
	onSelect={(_, info) => {
		const key = String(info.node.key);
		if (key.startsWith(LOAD_MORE_KEY_PREFIX)) {
			const parentKey = key.slice(LOAD_MORE_KEY_PREFIX.length);
			const meta = parentKey === "root" ? rootMeta : treeMetaRef.current.get(parentKey);
			if (!meta?.hasMore) return;
			const parsed = parentKey === "root" ? {prefixPath: [] as string[]} : parseFolderNodeKey(parentKey);
			const prefixPath = parentKey === "root" ? [] : [...parsed!.prefixPath, parsed!.name];
			void fetchTreePage({
				prefixPath,
				cursor: meta.cursor,
				append: true,
				parentNodeKey: parentKey === "root" ? null : parentKey
			});
			return;
		}
		if (key.startsWith("leaf:")) void loadDetail(key.slice(5));
	}}
/>
```

Use `RedisKeyLabel` for leaf titles in `scanNodesToDataNodes` (pass React node — update helper to accept render fn or map in page after fetch).

Prefer updating `scanNodesToDataNodes` to accept optional `renderLeafTitle: (key: string) => ReactNode`.

- [ ] **Step 6: Leaf title with RedisKeyLabel**

In fetch callback after `scanNodesToDataNodes`, map leaf nodes:

```typescript
newChildren.forEach((n) => {
	if (String(n.key).startsWith("leaf:")) {
		n.title = <RedisKeyLabel value={String(n.key).slice(5)} />;
	}
});
```

- [ ] **Step 7: Commit**

```bash
git add client/src/pages/RedisPage.tsx
git commit -m "feat(redis): v2 inline tree with filter and load-more"
```

---

### Task 5: Fix SCAN loop efficiency + edge cases

**Files:**
- Modify: `server/src/utils/redisKeyTreeScan.ts`

The Step 3 SCAN loop re-aggregates all `collected` keys each iteration — correct but O(n²). Refactor to incremental aggregation:

- [ ] **Step 1: Add `TreePageBuilder` class or mutable state**

```typescript
class TreePageBuilder {
	private folderSeen = new Set<string>();
	private nodes: ScanTreeNode[] = [];
	constructor(
		private prefix: string,
		private delimiter: string,
		private pageSize: number,
		private filterPattern: string
	) {}
	addKey(key: string): boolean {
		if (this.nodes.length >= this.pageSize) return false;
		// same logic as aggregateKeysToTreePage single key
		return true;
	}
	build(): ScanTreeNode[] { return sortTreeNodes(this.nodes); }
	isFull(): boolean { return this.nodes.length >= this.pageSize; }
}
```

Use in `scanKeyTree` SCAN loop — stop when `builder.isFull()`.

- [ ] **Step 2: Add test for incremental builder via exported `TreePageBuilder` or keep aggregate tests**

- [ ] **Step 3: Run all tests**

Run: `npm test`  
Expected: all PASS

- [ ] **Step 4: Commit**

```bash
git add server/src/utils/redisKeyTreeScan.ts
git commit -m "perf(redis): incremental tree page builder for scan-tree"
```

---

### Task 6: Regression + spec status

**Files:**
- Modify: `docs/superpowers/specs/2026-05-26-redis-key-tree-v2-design.md`
- Modify: `docs/superpowers/specs/2026-05-25-redis-key-tree-design.md`

- [ ] **Step 1: Build client**

Run: `npm run build`  
Expected: PASS

- [ ] **Step 2: Update spec status**

v2 spec: `状态：已实现`  
v1 spec: add header note「已由 v2 替代」

- [ ] **Step 3: Manual checklist**

- [ ] 空过滤：根级展示文件夹/叶子，底部「加载更多」
- [ ] 展开 `user`：子级就地展开，搜索框仍为空
- [ ] 子级「加载更多」追加节点
- [ ] 输入 `session` 过滤：树形结果正确
- [ ] 点击叶子：右侧详情正常
- [ ] 长 key 悬停 Popover 仍可用

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-05-25-redis-key-tree-design.md docs/superpowers/specs/2026-05-26-redis-key-tree-v2-design.md
git commit -m "docs(redis): mark key tree v2 implemented"
```

---

## Spec Coverage Checklist

| Spec requirement | Task |
|------------------|------|
| Remove breadcrumb / flat toggle | Task 4 |
| Inline folder expand | Task 4 `loadData` |
| 100 display slots, folder = 1 | Task 1, 2, 5 |
| Load more button only | Task 3, 4 |
| Filter empty = * | Task 2 `resolveScanMatchPattern` |
| Filter non-empty = pattern | Task 1 `matchRedisGlob` |
| Expand unchanged filter input | Task 4 |
| scan-tree API | Task 2 |
| keyDelimiter preserved | No change (v1) |
| Connection switch reset | Task 4 |

## Plan Self-Review Notes

- Fixed server/client boundary: no import from `client/` in server; `resolveDelimiter` duplicated minimally on server.
- SCAN loop initial plan was O(n²); Task 5 adds incremental builder (required for production).
- `aggregateKeysToTreePage` tests remain valid for aggregation rules.
- `hasMore` when page full mid-SCAN: return cursor !== "0" from Redis even if batch ended.

---

## Execution Handoff

**Plan complete and saved to `docs/superpowers/plans/2026-05-26-redis-key-tree-v2.md`. Two execution options:**

1. **Subagent-Driven (recommended)** — Fresh subagent per task, review between tasks  
2. **Inline Execution** — Run tasks in this session with checkpoints  

**Which approach?**
