# MySQL 数据库迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 node-tools 中新增 MySQL/MariaDB 数据库迁移页：手填源/目标连接，勾选表结构/表数据与非表对象，后台异步迁移并展示进度与日志。

**Architecture:** 纯 Node + `mysql2`；`migrateJobStore` 进程内任务；`mysqlMigrateService` 负责元数据、DDL/数据执行；`dbMigrate` 路由暴露测连/列对象/任务 API；前端 `DbMigratePage` 四步向导轮询进度。

**Tech Stack:** Fastify 5, mysql2, React 19, Ant Design 6, Axios, TypeScript, node:test

**Spec:** `docs/superpowers/specs/2026-07-20-db-migrate-design.md`

## Global Constraints

- 仅 MySQL/MariaDB；连接每次手填，不写入 configStore
- 目标已存在对象：跳过，不 DROP；日志 `SKIP existing <type> <name>`
- 数据冲突：`INSERT IGNORE`；batch size 默认 1000
- 同时最多 1 个 running 任务；再提交 429
- 日志最多约 5000 条；密码不进日志
- 响应统一 `Result<T>`；API 前缀 `/dbMigrate`；页面路由 `/db-migrate`
- 执行顺序：表结构 → 视图 → 函数 → 存储过程 → 触发器 → 事件 → 外键 → 表数据

---

## File Structure

| 文件 | 职责 |
|------|------|
| `server/src/types/dbMigrate.ts` | 连接、对象清单、勾选、任务状态类型 |
| `server/src/utils/mysqlDdlNormalize.ts` | 剥离 DEFINER、从 CREATE TABLE 拆除外键 |
| `server/src/utils/migrateJobStore.ts` | 内存任务、日志截断、取消、单任务锁 |
| `server/src/utils/mysqlMigrateService.ts` | 测连、列对象、跑迁移 |
| `server/src/routes/dbMigrate.ts` | HTTP 路由 |
| `server/tests/mysqlDdlNormalize.test.ts` | DDL 工具测试 |
| `server/tests/migrateJobStore.test.ts` | 任务存储测试 |
| `client/src/http/dbMigrate.ts` | API 封装 + 类型 |
| `client/src/pages/DbMigratePage.tsx` | 四步 UI |

**修改：** `package.json`、`server/src/index.ts`、`client/src/main.tsx`、`client/src/pages/HomePage.tsx`、`client/src/http/index.ts`

---

### Task 1: 安装 mysql2 与共享类型

**Files:**
- Modify: `package.json`
- Create: `server/src/types/dbMigrate.ts`

**Interfaces:**
- Produces: `MysqlConnectionConfig`, `TableInfo`, `TriggerInfo`, `SourceObjects`, `TableSelection`, `MigrationSelection`, `MigrateJobStatus`, `MigrateLogLevel`, `MigrateLogEntry`, `MigrateJob`, `MigrateJobPublic`

- [ ] **Step 1: 安装 mysql2**

Run:
```bash
cd /Users/b27/work/myProjects/node-tools
npm install mysql2
```

Expected: `package.json` dependencies 含 `"mysql2"`。

- [ ] **Step 2: 创建类型文件**

Create `server/src/types/dbMigrate.ts`:
```typescript
export interface MysqlConnectionConfig {
	host: string;
	port?: number;
	user: string;
	password: string;
	database: string;
}

export interface TableInfo {
	name: string;
	engine: string | null;
	tableRows: number;
	dataLength: number;
	indexLength: number;
	comment: string;
}

export interface TriggerInfo {
	name: string;
	tableName: string;
}

export interface NamedObject {
	name: string;
}

export interface SourceObjects {
	tables: TableInfo[];
	views: NamedObject[];
	procedures: NamedObject[];
	functions: NamedObject[];
	triggers: TriggerInfo[];
	events: NamedObject[];
}

export interface TableSelection {
	name: string;
	migrateSchema: boolean;
	migrateData: boolean;
}

export interface MigrationSelection {
	tables: TableSelection[];
	views: string[];
	procedures: string[];
	functions: string[];
	triggers: string[];
	events: string[];
}

export type MigrateJobStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type MigrateLogLevel = "info" | "warn" | "error" | "skip" | "success";

export interface MigrateLogEntry {
	index: number;
	ts: number;
	level: MigrateLogLevel;
	message: string;
}

export interface MigrateJob {
	id: string;
	status: MigrateJobStatus;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
	cancelRequested: boolean;
}

export interface MigrateJobPublic {
	id: string;
	status: MigrateJobStatus;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
}
```

- [ ] **Step 3: Commit**

```bash
git add package.json package-lock.json server/src/types/dbMigrate.ts
git commit -m "chore: add mysql2 and db migrate shared types"
```

---

### Task 2: mysqlDdlNormalize

**Files:**
- Create: `server/src/utils/mysqlDdlNormalize.ts`
- Test: `server/tests/mysqlDdlNormalize.test.ts`

**Interfaces:**
- Consumes: none
- Produces:
  - `stripDefiner(sql: string): {sql: string; changed: boolean}`
  - `splitCreateTableAndForeignKeys(createTableSql: string): {createTable: string; foreignKeys: string[]}`

- [ ] **Step 1: Write the failing test**

Create `server/tests/mysqlDdlNormalize.test.ts`:
```typescript
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {splitCreateTableAndForeignKeys, stripDefiner} from "../src/utils/mysqlDdlNormalize.ts";

describe("stripDefiner", () => {
	it("removes DEFINER clause", () => {
		const input = "CREATE DEFINER=`root`@`localhost` PROCEDURE `p`() BEGIN SELECT 1; END";
		const {sql, changed} = stripDefiner(input);
		assert.equal(changed, true);
		assert.match(sql, /^CREATE PROCEDURE/);
		assert.doesNotMatch(sql, /DEFINER/);
	});

	it("leaves SQL without DEFINER unchanged", () => {
		const input = "CREATE PROCEDURE `p`() BEGIN SELECT 1; END";
		const {sql, changed} = stripDefiner(input);
		assert.equal(changed, false);
		assert.equal(sql, input);
	});
});

describe("splitCreateTableAndForeignKeys", () => {
	it("strips inline FOREIGN KEY constraints into ALTER statements", () => {
		const ddl = `CREATE TABLE \`child\` (
  \`id\` int NOT NULL,
  \`parent_id\` int DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`fk_parent\` (\`parent_id\`),
  CONSTRAINT \`fk_parent\` FOREIGN KEY (\`parent_id\`) REFERENCES \`parent\` (\`id\`)
) ENGINE=InnoDB`;
		const {createTable, foreignKeys} = splitCreateTableAndForeignKeys(ddl);
		assert.doesNotMatch(createTable, /FOREIGN KEY/);
		assert.doesNotMatch(createTable, /CONSTRAINT `fk_parent`/);
		assert.equal(foreignKeys.length, 1);
		assert.match(foreignKeys[0], /ALTER TABLE `child` ADD CONSTRAINT `fk_parent` FOREIGN KEY/);
		assert.match(createTable, /PRIMARY KEY/);
		assert.match(createTable, /KEY `fk_parent`/);
	});
});
```

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
cd /Users/b27/work/myProjects/node-tools
npm test -- server/tests/mysqlDdlNormalize.test.ts
```

Expected: FAIL（模块不存在）

- [ ] **Step 3: Implement**

Create `server/src/utils/mysqlDdlNormalize.ts`:
```typescript
/** Matches `DEFINER=user@host` including backtick/quote forms. */
const DEFINER_RE =
	/\sDEFINER\s*=\s*(?:`[^`]+`|'[^']+'|"[^"]+"|[^\s@]+)\s*@\s*(?:`[^`]+`|'[^']+'|"[^"]+"|[^\s]+)/gi;

export function stripDefiner(sql: string): {sql: string; changed: boolean} {
	const stripped = sql.replace(DEFINER_RE, "");
	const changed = stripped !== sql;
	return {sql: stripped, changed};
}

/**
 * Remove CONSTRAINT ... FOREIGN KEY ... from CREATE TABLE body,
 * return ALTER TABLE ... ADD CONSTRAINT statements.
 */
export function splitCreateTableAndForeignKeys(createTableSql: string): {
	createTable: string;
	foreignKeys: string[];
} {
	const tableMatch = createTableSql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(`[^`]+`|[^\s(]+)/i);
	const tableName = tableMatch?.[1] ?? "`unknown`";

	const foreignKeys: string[] = [];
	// Match optional leading comma + CONSTRAINT ... FOREIGN KEY ... REFERENCES ...
	const fkRe =
		/,?\s*(CONSTRAINT\s+`[^`]+`\s+)?FOREIGN\s+KEY\s*\([^)]+\)\s*REFERENCES\s+`[^`]+`\s*\([^)]+\)(?:\s+ON\s+DELETE\s+\w+)?(?:\s+ON\s+UPDATE\s+\w+)?/gi;

	const createTable = createTableSql.replace(fkRe, (full, _constraintPrefix: string | undefined) => {
		const clause = full.replace(/^,\s*/, "").trim();
		foreignKeys.push(`ALTER TABLE ${tableName} ADD ${clause}`);
		return "";
	});

	// Clean double commas / trailing commas before closing paren
	const cleaned = createTable
		.replace(/,\s*,/g, ",")
		.replace(/,\s*\)/g, ")");

	return {createTable: cleaned, foreignKeys};
}
```

Note: If DEFINER regex is too greedy in practice, tighten until tests pass; keep tests as source of truth.

- [ ] **Step 4: Run tests**

```bash
npm test -- server/tests/mysqlDdlNormalize.test.ts
```

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/mysqlDdlNormalize.ts server/tests/mysqlDdlNormalize.test.ts
git commit -m "feat(db-migrate): add MySQL DDL normalize helpers"
```

---

### Task 3: migrateJobStore

**Files:**
- Create: `server/src/utils/migrateJobStore.ts`
- Test: `server/tests/migrateJobStore.test.ts`

**Interfaces:**
- Consumes: types from `server/src/types/dbMigrate.ts`
- Produces:
  - `createJob(): MigrateJob`
  - `getJob(id: string): MigrateJob | undefined`
  - `getPublicJob(id: string, after?: number): MigrateJobPublic | undefined`
  - `hasRunningJob(): boolean`
  - `appendLog(id, level, message): void`
  - `setPhase(id, phase): void`
  - `setProgress(id, done, total): void`
  - `bumpCount(id, key: 'success'|'skip'|'fail'): void`
  - `requestCancel(id): boolean`
  - `isCancelRequested(id): boolean`
  - `markRunning(id) / markCompleted(id) / markFailed(id, error) / markCancelled(id)`
  - `MAX_LOGS = 5000`
  - `resetStoreForTests(): void`（仅测试）

- [ ] **Step 1: Write the failing test**

Create `server/tests/migrateJobStore.test.ts`:
```typescript
import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import * as store from "../src/utils/migrateJobStore.ts";

describe("migrateJobStore", () => {
	beforeEach(() => store.resetStoreForTests());

	it("creates job and truncates logs at 5000", () => {
		const job = store.createJob();
		assert.equal(job.status, "pending");
		for (let i = 0; i < 5005; i++) {
			store.appendLog(job.id, "info", `line ${i}`);
		}
		const j = store.getJob(job.id)!;
		assert.ok(j.logs.length <= 5001); // 5000 + truncation notice, or == 5000 with notice replacing
		assert.ok(j.logs.some((l) => /truncat|截断/i.test(l.message)));
	});

	it("getPublicJob supports after cursor", () => {
		const job = store.createJob();
		store.appendLog(job.id, "info", "a");
		store.appendLog(job.id, "info", "b");
		store.appendLog(job.id, "info", "c");
		const pub = store.getPublicJob(job.id, 1)!;
		assert.equal(pub.logs.length, 2);
		assert.equal(pub.logs[0].message, "b");
	});

	it("hasRunningJob tracks single runner", () => {
		const a = store.createJob();
		store.markRunning(a.id);
		assert.equal(store.hasRunningJob(), true);
		store.markCompleted(a.id);
		assert.equal(store.hasRunningJob(), false);
	});

	it("requestCancel sets flag", () => {
		const job = store.createJob();
		assert.equal(store.requestCancel(job.id), true);
		assert.equal(store.isCancelRequested(job.id), true);
	});
});
```

- [ ] **Step 2: Run test — expect FAIL**

```bash
npm test -- server/tests/migrateJobStore.test.ts
```

- [ ] **Step 3: Implement store**

Create `server/src/utils/migrateJobStore.ts`:
```typescript
import {randomUUID} from "node:crypto";
import type {
	MigrateJob,
	MigrateJobPublic,
	MigrateLogEntry,
	MigrateLogLevel
} from "../types/dbMigrate.js";

export const MAX_LOGS = 5000;

const jobs = new Map<string, MigrateJob>();
let logSeq = 0;

export function resetStoreForTests() {
	jobs.clear();
	logSeq = 0;
}

function requireJob(id: string): MigrateJob {
	const job = jobs.get(id);
	if (!job) throw Object.assign(new Error("任务不存在"), {statusCode: 404});
	return job;
}

export function createJob(): MigrateJob {
	const job: MigrateJob = {
		id: randomUUID(),
		status: "pending",
		phase: "pending",
		progress: {done: 0, total: 0},
		counts: {success: 0, skip: 0, fail: 0},
		logs: [],
		createdAt: Date.now(),
		finishedAt: null,
		error: null,
		cancelRequested: false
	};
	jobs.set(job.id, job);
	return job;
}

export function getJob(id: string): MigrateJob | undefined {
	return jobs.get(id);
}

export function getPublicJob(id: string, after = -1): MigrateJobPublic | undefined {
	const job = jobs.get(id);
	if (!job) return undefined;
	const logs = job.logs.filter((l) => l.index > after);
	const {cancelRequested: _, ...rest} = job;
	return {...rest, logs};
}

export function hasRunningJob(): boolean {
	for (const j of jobs.values()) {
		if (j.status === "running" || j.status === "pending") {
			// pending counts as occupied once created for migration start; adjust:
			// Spec: only running blocks. Pending without runner should not block forever.
			if (j.status === "running") return true;
		}
	}
	return [...jobs.values()].some((j) => j.status === "running");
}

export function appendLog(id: string, level: MigrateLogLevel, message: string) {
	const job = requireJob(id);
	const entry: MigrateLogEntry = {index: logSeq++, ts: Date.now(), level, message};
	job.logs.push(entry);
	if (job.logs.length > MAX_LOGS) {
		job.logs.splice(0, job.logs.length - MAX_LOGS);
		job.logs[0] = {
			index: logSeq++,
			ts: Date.now(),
			level: "warn",
			message: "日志已截断（仅保留最近记录）"
		};
	}
}

export function setPhase(id: string, phase: string) {
	requireJob(id).phase = phase;
}

export function setProgress(id: string, done: number, total: number) {
	requireJob(id).progress = {done, total};
}

export function bumpCount(id: string, key: "success" | "skip" | "fail") {
	requireJob(id).counts[key] += 1;
}

export function requestCancel(id: string): boolean {
	const job = jobs.get(id);
	if (!job) return false;
	job.cancelRequested = true;
	return true;
}

export function isCancelRequested(id: string): boolean {
	return jobs.get(id)?.cancelRequested === true;
}

export function markRunning(id: string) {
	const job = requireJob(id);
	job.status = "running";
}

export function markCompleted(id: string) {
	const job = requireJob(id);
	job.status = "completed";
	job.finishedAt = Date.now();
}

export function markFailed(id: string, error: string) {
	const job = requireJob(id);
	job.status = "failed";
	job.error = error;
	job.finishedAt = Date.now();
}

export function markCancelled(id: string) {
	const job = requireJob(id);
	job.status = "cancelled";
	job.finishedAt = Date.now();
}
```

Fix `hasRunningJob` to **only** check `status === "running"` (per spec). Remove pending from the block logic.

- [ ] **Step 4: Run tests — expect PASS**

```bash
npm test -- server/tests/migrateJobStore.test.ts
```

If truncation assertion is brittle, adjust implementation so after overflow: length === MAX_LOGS and first or last message mentions 截断.

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/migrateJobStore.ts server/tests/migrateJobStore.test.ts
git commit -m "feat(db-migrate): add in-memory migrate job store"
```

---

### Task 4: mysqlMigrateService — 连接与列对象

**Files:**
- Create: `server/src/utils/mysqlMigrateService.ts`

**Interfaces:**
- Consumes: `MysqlConnectionConfig`, `SourceObjects`, `mysql2/promise`
- Produces:
  - `testConnection(cfg): Promise<{version: string}>`
  - `listObjects(cfg): Promise<SourceObjects>`
  - `createConnection(cfg)` internal helper
  - `normalizeSelection(sel, targetHasTable: (name)=>Promise<boolean>): Promise<MigrationSelection>` — auto-add schema when data selected and target missing table

- [ ] **Step 1: Implement connection helpers + listObjects + testConnection**

Create `server/src/utils/mysqlMigrateService.ts` with at least:

```typescript
import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import type {
	MigrationSelection,
	MysqlConnectionConfig,
	SourceObjects,
	TableInfo
} from "../types/dbMigrate.js";
import * as jobStore from "./migrateJobStore.js";
import {splitCreateTableAndForeignKeys, stripDefiner} from "./mysqlDdlNormalize.js";

export function toPoolOptions(cfg: MysqlConnectionConfig) {
	return {
		host: cfg.host,
		port: cfg.port ?? 3306,
		user: cfg.user,
		password: cfg.password,
		database: cfg.database,
		multipleStatements: false
	};
}

export async function testConnection(cfg: MysqlConnectionConfig): Promise<{version: string}> {
	const conn = await mysql.createConnection(toPoolOptions(cfg));
	try {
		const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS version");
		return {version: String(rows[0]?.version ?? "")};
	} finally {
		await conn.end();
	}
}

export async function listObjects(cfg: MysqlConnectionConfig): Promise<SourceObjects> {
	const conn = await mysql.createConnection(toPoolOptions(cfg));
	try {
		const db = cfg.database;
		const [tables] = await conn.query<RowDataPacket[]>(
			`SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_ROWS AS tableRows,
			        DATA_LENGTH AS dataLength, INDEX_LENGTH AS indexLength, TABLE_COMMENT AS comment
			 FROM INFORMATION_SCHEMA.TABLES
			 WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
			 ORDER BY TABLE_NAME`,
			[db]
		);
		const [views] = await conn.query<RowDataPacket[]>(
			`SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
			[db]
		);
		const [procedures] = await conn.query<RowDataPacket[]>(
			`SELECT ROUTINE_NAME AS name FROM INFORMATION_SCHEMA.ROUTINES
			 WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE' ORDER BY ROUTINE_NAME`,
			[db]
		);
		const [functions] = await conn.query<RowDataPacket[]>(
			`SELECT ROUTINE_NAME AS name FROM INFORMATION_SCHEMA.ROUTINES
			 WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION' ORDER BY ROUTINE_NAME`,
			[db]
		);
		const [triggers] = await conn.query<RowDataPacket[]>(
			`SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName
			 FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
			[db]
		);
		const [events] = await conn.query<RowDataPacket[]>(
			`SELECT EVENT_NAME AS name FROM INFORMATION_SCHEMA.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`,
			[db]
		);

		return {
			tables: tables.map((t) => ({
				name: String(t.name),
				engine: t.engine == null ? null : String(t.engine),
				tableRows: Number(t.tableRows ?? 0),
				dataLength: Number(t.dataLength ?? 0),
				indexLength: Number(t.indexLength ?? 0),
				comment: String(t.comment ?? "")
			})) satisfies TableInfo[],
			views: views.map((v) => ({name: String(v.name)})),
			procedures: procedures.map((p) => ({name: String(p.name)})),
			functions: functions.map((f) => ({name: String(f.name)})),
			triggers: triggers.map((t) => ({name: String(t.name), tableName: String(t.tableName)})),
			events: events.map((e) => ({name: String(e.name)}))
		};
	} finally {
		await conn.end();
	}
}

export async function targetHasTable(conn: Connection, database: string, table: string): Promise<boolean> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT 1 AS ok FROM INFORMATION_SCHEMA.TABLES
		 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 1`,
		[database, table]
	);
	return rows.length > 0;
}

/** Auto-enable migrateSchema when migrateData and target missing table. Returns selection + notes. */
export async function normalizeSelection(
	sel: MigrationSelection,
	targetCfg: MysqlConnectionConfig
): Promise<{selection: MigrationSelection; autoSchemaTables: string[]}> {
	const conn = await mysql.createConnection(toPoolOptions(targetCfg));
	const autoSchemaTables: string[] = [];
	try {
		const tables = [];
		for (const t of sel.tables) {
			let migrateSchema = t.migrateSchema;
			if (t.migrateData && !migrateSchema) {
				const exists = await targetHasTable(conn, targetCfg.database, t.name);
				if (!exists) {
					migrateSchema = true;
					autoSchemaTables.push(t.name);
				}
			}
			if (migrateSchema || t.migrateData) {
				tables.push({...t, migrateSchema});
			}
		}
		return {selection: {...sel, tables}, autoSchemaTables};
	} finally {
		await conn.end();
	}
}
```

- [ ] **Step 2: Smoke-check TypeScript compiles on the new file**

```bash
npx tsc --noEmit -p tsconfig.json 2>&1 | head -40
```

Expected: 无与 `mysqlMigrateService` / `dbMigrate` 相关的错误（client 排除在外则忽略 client）。

- [ ] **Step 3: Commit**

```bash
git add server/src/utils/mysqlMigrateService.ts
git commit -m "feat(db-migrate): list objects and test MySQL connection"
```

---

### Task 5: mysqlMigrateService — 执行迁移

**Files:**
- Modify: `server/src/utils/mysqlMigrateService.ts`

**Interfaces:**
- Consumes: jobStore, ddl normalize, selection
- Produces: `startMigrationJob(jobId, source, target, selection): void`（fire-and-forget async IIFE）

- [ ] **Step 1: Add object-exists helpers and migration runner**

Append to `mysqlMigrateService.ts` (implement fully; key behaviors):

1. `objectExists(conn, type, name)` via INFORMATION_SCHEMA for table/view/routine/trigger/event
2. `fetchCreateSql(conn, type, name)` via `SHOW CREATE ...`
3. For tables with schema:
   - if exists → appendLog SKIP + bump skip
   - else SHOW CREATE TABLE → split FK → stripDefiner → execute createTable → success
   - collect FK alters for later
4. Views: up to 3 rounds over remaining view list; each attempt create; exists→skip; fail keep for next round; after rounds leftover FAIL
5. Functions then procedures then triggers then events: exists→skip; else create (stripDefiner); trigger missing base table → FAIL with message
6. Apply collected FK alters; exists-like duplicate → SKIP
7. Data phase: `SET FOREIGN_KEY_CHECKS=0` on target; for each data table:
   - if !targetHasTable → FAIL
   - `SELECT * FROM \`t\` LIMIT batch OFFSET` loop OR primary-key cursor; prefer simple `LIMIT/OFFSET` for v1
   - build `INSERT IGNORE INTO ... VALUES (...)` 
   - on batch error retry once; then FAIL table and continue
   - log ignored rows when `result.affectedRows < batch.length`
8. Between objects: if `isCancelRequested` → markCancelled and return
9. Connection loss → markFailed
10. Never log passwords

Skeleton signature:

```typescript
export function startMigrationJob(
	jobId: string,
	source: MysqlConnectionConfig,
	target: MysqlConnectionConfig,
	selection: MigrationSelection
): void {
	void (async () => {
		jobStore.markRunning(jobId);
		let sourceConn: Connection | null = null;
		let targetConn: Connection | null = null;
		try {
			sourceConn = await mysql.createConnection(toPoolOptions(source));
			targetConn = await mysql.createConnection(toPoolOptions(target));
			// ... phases as specified ...
			if (jobStore.isCancelRequested(jobId)) {
				jobStore.markCancelled(jobId);
				jobStore.appendLog(jobId, "warn", "任务已取消");
				return;
			}
			jobStore.markCompleted(jobId);
			jobStore.appendLog(jobId, "success", "迁移完成");
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			jobStore.appendLog(jobId, "error", msg);
			jobStore.markFailed(jobId, msg);
		} finally {
			await sourceConn?.end().catch(() => undefined);
			await targetConn?.end().catch(() => undefined);
		}
	})();
}
```

Also export `computeWorkTotal(selection)` for progress.total at start.

Progress: increment `done` after each object/table data completes (success/skip/fail).

- [ ] **Step 2: Manual sanity (optional if no MySQL)**

If local MySQL available, quick check with two databases; otherwise skip.

- [ ] **Step 3: Commit**

```bash
git add server/src/utils/mysqlMigrateService.ts
git commit -m "feat(db-migrate): implement async schema and data migration runner"
```

---

### Task 6: Fastify 路由注册

**Files:**
- Create: `server/src/routes/dbMigrate.ts`
- Modify: `server/src/index.ts`

**Interfaces:**
- Consumes: `testConnection`, `listObjects`, `normalizeSelection`, `startMigrationJob`, jobStore
- Produces: routes under `/dbMigrate`

- [ ] **Step 1: Create routes**

Create `server/src/routes/dbMigrate.ts`:
```typescript
import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import type {MigrationSelection, MysqlConnectionConfig} from "../types/dbMigrate.js";
import * as jobStore from "../utils/migrateJobStore.js";
import * as migrate from "../utils/mysqlMigrateService.js";

function isConn(v: unknown): v is MysqlConnectionConfig {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return typeof o.host === "string" && typeof o.user === "string" && typeof o.database === "string"
		&& typeof o.password === "string";
}

export async function dbMigrateRoutes(fastify: FastifyInstance) {
	fastify.post("/test-connection", async (request) => {
		try {
			const body = request.body as {connection?: MysqlConnectionConfig};
			if (!isConn(body.connection)) return Result.error(400, "连接信息不完整");
			return Result.ok(await migrate.testConnection(body.connection));
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "连接失败");
		}
	});

	fastify.post("/objects", async (request) => {
		try {
			const body = request.body as {connection?: MysqlConnectionConfig};
			if (!isConn(body.connection)) return Result.error(400, "连接信息不完整");
			return Result.ok(await migrate.listObjects(body.connection));
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "列出对象失败");
		}
	});

	fastify.post("/jobs", async (request) => {
		try {
			if (jobStore.hasRunningJob()) {
				return Result.error(429, "已有迁移任务正在运行");
			}
			const body = request.body as {
				source?: MysqlConnectionConfig;
				target?: MysqlConnectionConfig;
				selection?: MigrationSelection;
			};
			if (!isConn(body.source) || !isConn(body.target) || !body.selection) {
				return Result.error(400, "参数不完整");
			}
			const {selection, autoSchemaTables} = await migrate.normalizeSelection(body.selection, body.target);
			const job = jobStore.createJob();
			if (autoSchemaTables.length) {
				jobStore.appendLog(
					job.id,
					"info",
					`已自动补上表结构迁移: ${autoSchemaTables.join(", ")}`
				);
			}
			migrate.startMigrationJob(job.id, body.source, body.target, selection);
			return Result.ok({jobId: job.id, autoSchemaTables});
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "创建任务失败");
		}
	});

	fastify.get<{Params: {id: string}; Querystring: {after?: string}}>("/jobs/:id", async (request) => {
		const after = request.query.after != null ? Number(request.query.after) : -1;
		const job = jobStore.getPublicJob(request.params.id, Number.isFinite(after) ? after : -1);
		if (!job) return Result.error(404, "任务不存在");
		return Result.ok(job);
	});

	fastify.post<{Params: {id: string}}>("/jobs/:id/cancel", async (request) => {
		const ok = jobStore.requestCancel(request.params.id);
		if (!ok) return Result.error(404, "任务不存在");
		return Result.ok({ok: true});
	});
}
```

- [ ] **Step 2: Register in `server/src/index.ts`**

Add import:
```typescript
import {dbMigrateRoutes} from "./routes/dbMigrate.js";
```

Register:
```typescript
await fastify.register(dbMigrateRoutes, {prefix: "/dbMigrate"});
```

Add to `SPA_ROUTES`:
```typescript
"/db-migrate"
```

Add to `API_PREFIXES`:
```typescript
"/dbMigrate"
```

- [ ] **Step 3: Commit**

```bash
git add server/src/routes/dbMigrate.ts server/src/index.ts
git commit -m "feat(db-migrate): register Fastify migration routes"
```

---

### Task 7: 前端 API 封装

**Files:**
- Create: `client/src/http/dbMigrate.ts`
- Modify: `client/src/http/index.ts`

**Interfaces:**
- Produces: `testConnection`, `listObjects`, `createJob`, `getJob`, `cancelJob` matching server payloads

- [ ] **Step 1: Create http module**

Create `client/src/http/dbMigrate.ts`:
```typescript
import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/dbMigrate");

export interface MysqlConnectionConfig {
	host: string;
	port?: number;
	user: string;
	password: string;
	database: string;
}

export interface TableInfo {
	name: string;
	engine: string | null;
	tableRows: number;
	dataLength: number;
	indexLength: number;
	comment: string;
}

export interface TriggerInfo {
	name: string;
	tableName: string;
}

export interface SourceObjects {
	tables: TableInfo[];
	views: {name: string}[];
	procedures: {name: string}[];
	functions: {name: string}[];
	triggers: TriggerInfo[];
	events: {name: string}[];
}

export interface TableSelection {
	name: string;
	migrateSchema: boolean;
	migrateData: boolean;
}

export interface MigrationSelection {
	tables: TableSelection[];
	views: string[];
	procedures: string[];
	functions: string[];
	triggers: string[];
	events: string[];
}

export interface MigrateLogEntry {
	index: number;
	ts: number;
	level: string;
	message: string;
}

export interface MigrateJobPublic {
	id: string;
	status: string;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
}

export function testConnection(connection: MysqlConnectionConfig) {
	return defaultInstance.post<{version: string}>(BASE + "/test-connection", {connection});
}

export function listObjects(connection: MysqlConnectionConfig) {
	return defaultInstance.post<SourceObjects>(BASE + "/objects", {connection});
}

export function createJob(
	source: MysqlConnectionConfig,
	target: MysqlConnectionConfig,
	selection: MigrationSelection
) {
	return defaultInstance.post<{jobId: string; autoSchemaTables: string[]}>(BASE + "/jobs", {
		source,
		target,
		selection
	});
}

export function getJob(id: string, after?: number) {
	const q = after != null ? `?after=${after}` : "";
	return defaultInstance.get<MigrateJobPublic>(BASE + `/jobs/${id}${q}`);
}

export function cancelJob(id: string) {
	return defaultInstance.post<{ok: boolean}>(BASE + `/jobs/${id}/cancel`);
}

export default {testConnection, listObjects, createJob, getJob, cancelJob};
```

- [ ] **Step 2: Export from index**

In `client/src/http/index.ts` add:
```typescript
import dbMigrate from "./dbMigrate.ts";
// in export { ..., dbMigrate }
```

- [ ] **Step 3: Commit**

```bash
git add client/src/http/dbMigrate.ts client/src/http/index.ts
git commit -m "feat(db-migrate): add client API module"
```

---

### Task 8: DbMigratePage UI + 路由入口

**Files:**
- Create: `client/src/pages/DbMigratePage.tsx`
- Modify: `client/src/main.tsx`
- Modify: `client/src/pages/HomePage.tsx`

**Interfaces:**
- Consumes: `client/src/http/dbMigrate.ts`

- [ ] **Step 1: Implement page**

Create `client/src/pages/DbMigratePage.tsx` with Ant Design:

- Top: back `Link` to `/` + title「数据库迁移」
- `Steps` current 0..3: 连接 / 选择对象 / 确认 / 进度
- Step 0: two `Card` forms（源/目标）fields host port user password database；各一「测试连接」按钮调用 `testConnection`；「下一步」需两侧测通（或允许强制继续——默认两侧测通）
- Step 1: on enter call `listObjects(source)`；
  - Table: columns 表名、引擎、行数、数据大小（格式化字节）、索引大小、迁结构 Checkbox、迁数据 Checkbox；顶部 Input 过滤 + 全选结构/全选数据/清空
  - Tabs: 视图/存储过程/函数/触发器/事件 — `Checkbox.Group` 或 Table rowSelection
- Step 2: 摘要已选数量；展示将自动补结构的提示在提交后用返回的 `autoSchemaTables`；「开始迁移」→ `createJob` → step 3
- Step 3: `useEffect` 每 1s `getJob(jobId, lastLogIndex)`；合并 logs；`Progress`；counts Tags；日志 `Typography.Paragraph`/`pre` 可滚动；复制按钮；下载 blob `.txt`；取消按钮 `cancelJob`；status 终态停轮询

Format bytes helper inline:
```typescript
function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
```

Keep styles consistent with other tool pages (`page-container`, dark theme via existing ConfigProvider).

- [ ] **Step 2: Wire routes**

`client/src/main.tsx`:
```typescript
import DbMigratePage from './pages/DbMigratePage'
// Route path="/db-migrate" element={<DbMigratePage />}
```

`HomePage.tsx` menuItems 增加：
```typescript
{
  path: '/db-migrate',
  title: '数据库迁移',
  description: 'MySQL 架构与表数据迁移，支持按表筛选与后台进度',
  icon: SwapOutlined, // or CloudSyncOutlined / DatabaseOutlined — pick CloudSyncOutlined if unused
}
```

Import `CloudSyncOutlined` from `@ant-design/icons` if using it.

- [ ] **Step 3: Typecheck client**

```bash
cd /Users/b27/work/myProjects/node-tools/client && npx tsc -b --pretty false 2>&1 | head -50
```

Expected: 无 DbMigrate 相关错误。

- [ ] **Step 4: Commit**

```bash
git add client/src/pages/DbMigratePage.tsx client/src/main.tsx client/src/pages/HomePage.tsx
git commit -m "feat(db-migrate): add migration wizard page and navigation"
```

---

### Task 9: 端到端核对与文档对齐

**Files:**
- Verify only（必要时小修）

- [ ] **Step 1: 跑全部单元测试**

```bash
cd /Users/b27/work/myProjects/node-tools
npm test
```

Expected: 既有测试 + mysqlDdlNormalize + migrateJobStore 全 PASS。

- [ ] **Step 2: 对照 spec 成功标准 checklist**

1. 手填双连接、列表含大小/行数、非表对象可勾 — UI + `/objects`
2. 只结构 / 结构+数据 — selection + runner
3. 已存在 SKIP 日志 — runner
4. 后台任务+轮询日志 — job store + page
5. 密码不落盘不进日志 — 无 configStore 写入；appendLog 不用 password

- [ ] **Step 3: 若有缺口，修最小 diff 后 commit**

```bash
git add -A
git status
# only if fixes:
git commit -m "fix(db-migrate): address spec checklist gaps"
```

---

## Self-Review (plan vs spec)

| Spec 要求 | Task |
|-----------|------|
| MySQL only + mysql2 | 1, 4 |
| 手填连接不落盘 | 4, 6, 8 |
| 表大小/行数筛选勾选结构/数据 | 4, 8 |
| 非表独立勾选 | 4, 8 |
| 完整对象类型 + 执行顺序 | 5 |
| 冲突跳过 + 日志 | 5 |
| INSERT IGNORE 数据 | 5 |
| 后台任务/进度/取消/429 | 3, 5, 6 |
| API 五端点 | 6 |
| 前端四步+下载日志 | 8 |
| DEFINER 规范化 | 2, 5 |
| 数据未勾结构自动补 | 4 normalizeSelection |
| YAGNI 未引入持久化/多引擎 | 全任务遵守 |

Placeholder scan: 无 TBD；Task 5 含完整行为清单与入口签名。类型名在 Task 1/3/7 一致。
