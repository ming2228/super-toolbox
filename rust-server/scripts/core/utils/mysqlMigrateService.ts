import mysql, {type Connection, type ResultSetHeader, type RowDataPacket} from "../../storage/databases.js";
import type {
	DbMapping,
	MigrateLogLevel,
	MigrationSelection,
	MysqlConnectionConfig,
	MysqlServerConfig,
	SourceObjects,
	TableInfo
} from "../types/dbMigrate.js";
import * as jobStore from "./migrateJobStore.js";
import {splitCreateTableAndForeignKeys, stripDefiner} from "./mysqlDdlNormalize.js";
import {mysqlTransportOptions} from "./mysqlTransport.js";
import {
	buildDataQueryBatchSql,
	filterRowToColumns,
	intersectColumns,
	normalizeUserSql,
	parseUserLimit,
	probeQueryColumnNames,
	stripOuterLimit
} from "./mysqlDataQuery.js";

const DATA_BATCH_SIZE = 1000;
const VIEW_MAX_ROUNDS = 3;
/** Log a heartbeat while copying a large table so the UI does not look frozen. */
const DATA_HEARTBEAT_ROWS = 5000;

type SchemaObjectType = "table" | "view" | "function" | "procedure" | "trigger" | "event";

/** Set per mapping so migrate* helpers log with `[src→tgt]` prefix. */
let activeLogPrefix = "";

function jobLog(jobId: string, level: MigrateLogLevel, message: string) {
	jobStore.appendLog(jobId, level, activeLogPrefix ? `${activeLogPrefix}${message}` : message);
}

export function toPoolOptions(cfg: MysqlConnectionConfig) {
	return {
		host: cfg.host,
		port: cfg.port ?? 3306,
		user: cfg.user,
		password: cfg.password,
		database: cfg.database,
		...mysqlTransportOptions(cfg.transport),
		multipleStatements: false
	};
}

/** Normalize loopback hosts so localhost / 127.0.0.1 / ::1 compare equal. */
export function normalizeMysqlHost(host: string): string {
	const h = host.trim().toLowerCase();
	if (h === "127.0.0.1" || h === "::1" || h === "localhost") return "localhost";
	return h;
}

/** True when both configs point at the same MySQL schema (host+port+database). */
export function isSameMysqlDatabase(a: MysqlConnectionConfig, b: MysqlConnectionConfig): boolean {
	return (
		normalizeMysqlHost(a.host) === normalizeMysqlHost(b.host) &&
		(a.port ?? 3306) === (b.port ?? 3306) &&
		a.database === b.database
	);
}

export function isValidMysqlDatabaseName(name: string): boolean {
	return name.length > 0 && name.length <= 64 && /^[A-Za-z0-9_$]+$/.test(name);
}

export function isSameMysqlServer(a: MysqlServerConfig, b: MysqlServerConfig): boolean {
	return (
		normalizeMysqlHost(a.host) === normalizeMysqlHost(b.host) &&
		(a.port ?? 3306) === (b.port ?? 3306)
	);
}

export function toServerPoolOptions(cfg: MysqlServerConfig) {
	return {
		host: cfg.host,
		port: cfg.port ?? 3306,
		user: cfg.user,
		password: cfg.password,
		...mysqlTransportOptions(cfg.transport),
		multipleStatements: false
	};
}

export const SYSTEM_DATABASES = new Set([
	"information_schema",
	"mysql",
	"performance_schema",
	"sys"
]);

export function filterUserDatabases(names: string[]): string[] {
	return names.filter((n) => !SYSTEM_DATABASES.has(n));
}

export function withDatabase(server: MysqlServerConfig, database: string): MysqlConnectionConfig {
	return {...server, database};
}

export function computeMappingsWorkTotal(mappings: DbMapping[], createDbCount: number): number {
	return mappings.reduce((sum, m) => sum + computeWorkTotal(m.selection), 0) + createDbCount;
}

/** Count unique missing target DB names (shared targets must not over-count create progress). */
export function countUniqueMissingTargets(names: string[]): number {
	return new Set(names).size;
}

/** Same server + same DB name + any migrateData — reject at job create. */
export function mappingHasForbiddenSelfDataCopy(
	source: MysqlServerConfig,
	target: MysqlServerConfig,
	m: DbMapping
): boolean {
	if (!isSameMysqlServer(source, target)) return false;
	if (m.sourceDatabase !== m.targetDatabase) return false;
	return m.selection.tables.some((t) => t.migrateData);
}

async function createConnection(cfg: MysqlConnectionConfig): Promise<Connection> {
	return mysql.createConnection(toPoolOptions(cfg));
}

export async function testConnection(
	cfg: MysqlServerConfig | MysqlConnectionConfig
): Promise<{version: string}> {
	const hasDb = "database" in cfg && Boolean(cfg.database);
	const conn = await mysql.createConnection(
		hasDb ? toPoolOptions(cfg as MysqlConnectionConfig) : toServerPoolOptions(cfg)
	);
	try {
		const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS version");
		return {version: String(rows[0]?.version ?? "")};
	} finally {
		await conn.end();
	}
}

export async function listDatabases(cfg: MysqlServerConfig): Promise<string[]> {
	const conn = await mysql.createConnection(toServerPoolOptions(cfg));
	try {
		const [rows] = await conn.query<RowDataPacket[]>(
			`SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY SCHEMA_NAME`
		);
		return filterUserDatabases(rows.map((r) => String(r.name)));
	} finally {
		await conn.end();
	}
}

export async function listObjects(cfg: MysqlConnectionConfig): Promise<SourceObjects> {
	const conn = await createConnection(cfg);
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
	const conn = await createConnection(targetCfg);
	const autoSchemaTables: string[] = [];
	try {
		const tables: MigrationSelection["tables"] = [];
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

export function computeWorkTotal(selection: MigrationSelection): number {
	const schemaTables = selection.tables.filter((t) => t.migrateSchema).length;
	const dataTables = selection.tables.filter((t) => t.migrateData).length;
	return (
		schemaTables +
		selection.views.length +
		selection.functions.length +
		selection.procedures.length +
		selection.triggers.length +
		selection.events.length +
		dataTables
	);
}

/** Serialize plain objects/arrays for INSERT binding; leave Date/Buffer/null/primitives alone. */
export function serializeCellValue(v: unknown): unknown {
	if (v === null || v === undefined) return v;
	if (v instanceof Date || Buffer.isBuffer(v)) return v;
	if (typeof v === "object") return JSON.stringify(v);
	return v;
}

function quoteIdent(name: string): string {
	return `\`${name.replace(/`/g, "``")}\``;
}

function errMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export async function databaseExists(conn: Connection, name: string): Promise<boolean> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT 1 AS ok FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 1`,
		[name]
	);
	return rows.length > 0;
}

export async function databaseExistsOnServer(
	server: MysqlServerConfig,
	name: string
): Promise<boolean> {
	const conn = await mysql.createConnection(toServerPoolOptions(server));
	try {
		return await databaseExists(conn, name);
	} finally {
		await conn.end();
	}
}

export async function buildCreateDatabaseSql(
	sourceConn: Connection,
	sourceDb: string,
	targetDb: string
): Promise<string> {
	try {
		const [rows] = await sourceConn.query<RowDataPacket[]>(
			`SHOW CREATE DATABASE ${quoteIdent(sourceDb)}`
		);
		const raw = rows[0]
			? String(Object.values(rows[0]).find((v) => String(v).includes("CREATE")) ?? "")
			: "";
		if (raw) {
			const escaped = sourceDb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const quoted = quoteIdent(sourceDb).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const replaced = raw.replace(
				new RegExp(`DATABASE\\s+(?:${quoted}|${escaped})`, "i"),
				`DATABASE ${quoteIdent(targetDb)}`
			);
			if (replaced !== raw) return replaced;
		}
	} catch {
		/* fall through */
	}
	return `CREATE DATABASE ${quoteIdent(targetDb)} DEFAULT CHARACTER SET utf8mb4`;
}

/**
 * Create target DB when missing. Progress +1 only when create is attempted
 * (caller pre-counts missing DBs into total). Success and fail both bump.
 */
export async function ensureTargetDatabase(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	sourceDb: string,
	targetDb: string,
	doneRef: {done: number; total: number}
): Promise<"ok" | "fail" | "cancelled"> {
	if (cancelled(jobId)) return "cancelled";
	if (await databaseExists(targetConn, targetDb)) {
		return "ok";
	}
	jobStore.setPhase(jobId, "createDatabase");
	try {
		const sql = await buildCreateDatabaseSql(sourceConn, sourceDb, targetDb);
		jobLog(jobId, "info", `目标库不存在，执行: ${sql}`);
		await targetConn.query(sql);
		finishSuccess(jobId, `创建数据库 ${targetDb}`, doneRef);
		return "ok";
	} catch (e) {
		if (isFatalConnectionError(e)) throw e;
		finishFail(jobId, `FAIL create database ${targetDb}: ${errMessage(e)}`, doneRef);
		return "fail";
	}
}

export function isFatalConnectionError(e: unknown): boolean {
	if (!e || typeof e !== "object") return false;
	const err = e as {fatal?: boolean; code?: string};
	if (err.fatal === true) return true;
	const code = err.code ?? "";
	return (
		code === "PROTOCOL_CONNECTION_LOST" ||
		code === "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR" ||
		code === "ECONNRESET" ||
		code === "ECONNREFUSED" ||
		code === "ETIMEDOUT" ||
		code === "ENOTFOUND" ||
		code === "ER_SERVER_SHUTDOWN"
	);
}

export function isDuplicateObjectError(e: unknown): boolean {
	if (!e || typeof e !== "object") return false;
	const err = e as {errno?: number; code?: string; message?: string};
	const errno = err.errno ?? 0;
	// 1050 table/view exists, 1304 routine exists, 1359 trigger exists, 1539 event exists,
	// 1826 FK name conflict, 1061 duplicate key name, 121 duplicate key (legacy).
	if ([1050, 1304, 1359, 1539, 1826, 121, 1061].includes(errno)) return true;
	const msg = (err.message ?? "").toLowerCase();
	// Object-exists phrasing only — do not match bare "duplicate" (e.g. Duplicate column name).
	return msg.includes("already exists");
}

async function objectExists(
	conn: Connection,
	database: string,
	type: SchemaObjectType,
	name: string
): Promise<boolean> {
	let sql: string;
	let params: string[];
	switch (type) {
		case "table":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.TABLES
			       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 1`;
			params = [database, name];
			break;
		case "view":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.VIEWS
			       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1`;
			params = [database, name];
			break;
		case "function":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.ROUTINES
			       WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = 'FUNCTION' LIMIT 1`;
			params = [database, name];
			break;
		case "procedure":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.ROUTINES
			       WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = 'PROCEDURE' LIMIT 1`;
			params = [database, name];
			break;
		case "trigger":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.TRIGGERS
			       WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? LIMIT 1`;
			params = [database, name];
			break;
		case "event":
			sql = `SELECT 1 AS ok FROM INFORMATION_SCHEMA.EVENTS
			       WHERE EVENT_SCHEMA = ? AND EVENT_NAME = ? LIMIT 1`;
			params = [database, name];
			break;
	}
	const [rows] = await conn.query<RowDataPacket[]>(sql, params);
	return rows.length > 0;
}

async function fetchCreateSql(conn: Connection, type: SchemaObjectType, name: string): Promise<string> {
	const q = quoteIdent(name);
	let showSql: string;
	let preferredKey: string;
	switch (type) {
		case "table":
			showSql = `SHOW CREATE TABLE ${q}`;
			preferredKey = "Create Table";
			break;
		case "view":
			showSql = `SHOW CREATE VIEW ${q}`;
			preferredKey = "Create View";
			break;
		case "function":
			showSql = `SHOW CREATE FUNCTION ${q}`;
			preferredKey = "Create Function";
			break;
		case "procedure":
			showSql = `SHOW CREATE PROCEDURE ${q}`;
			preferredKey = "Create Procedure";
			break;
		case "trigger":
			showSql = `SHOW CREATE TRIGGER ${q}`;
			preferredKey = "SQL Original Statement";
			break;
		case "event":
			showSql = `SHOW CREATE EVENT ${q}`;
			preferredKey = "Create Event";
			break;
	}
	const [rows] = await conn.query<RowDataPacket[]>(showSql);
	const row = rows[0];
	if (!row) throw new Error(`SHOW CREATE returned no row for ${type} ${name}`);
	if (preferredKey in row && row[preferredKey] != null) return String(row[preferredKey]);
	const fallbackKey = Object.keys(row).find(
		(k) => /create|statement/i.test(k) && k.toLowerCase() !== "table" && !/name/i.test(k)
	);
	if (fallbackKey && row[fallbackKey] != null) return String(row[fallbackKey]);
	throw new Error(`Could not parse CREATE SQL for ${type} ${name}`);
}

function bumpDone(jobId: string, doneRef: {done: number; total: number}) {
	doneRef.done += 1;
	jobStore.setProgress(jobId, doneRef.done, doneRef.total);
}

function finishSkip(jobId: string, type: string, name: string, doneRef: {done: number; total: number}) {
	jobLog(jobId, "skip", `SKIP existing ${type} ${name}`);
	jobStore.bumpCount(jobId, "skip");
	bumpDone(jobId, doneRef);
}

function finishSuccess(jobId: string, message: string, doneRef: {done: number; total: number}) {
	jobLog(jobId, "success", message);
	jobStore.bumpCount(jobId, "success");
	bumpDone(jobId, doneRef);
}

function finishFail(jobId: string, message: string, doneRef: {done: number; total: number}) {
	jobLog(jobId, "error", message);
	jobStore.bumpCount(jobId, "fail");
	bumpDone(jobId, doneRef);
}

function cancelled(jobId: string): boolean {
	if (!jobStore.isCancelRequested(jobId)) return false;
	activeLogPrefix = "";
	jobStore.markCancelled(jobId);
	jobLog(jobId, "warn", "任务已取消");
	return true;
}

async function migrateTableSchemas(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	targetDb: string,
	tableNames: string[],
	doneRef: {done: number; total: number},
	foreignKeys: string[]
): Promise<"ok" | "cancelled"> {
	jobStore.setPhase(jobId, "tables");
	for (const name of tableNames) {
		if (cancelled(jobId)) return "cancelled";
		try {
			if (await objectExists(targetConn, targetDb, "table", name)) {
				finishSkip(jobId, "table", name, doneRef);
				continue;
			}
			const raw = await fetchCreateSql(sourceConn, "table", name);
			const {sql: stripped, changed} = stripDefiner(raw);
			if (changed) {
				jobLog(jobId, "info", `已剥离 DEFINER: table ${name}`);
			}
			const {createTable, foreignKeys: fks} = splitCreateTableAndForeignKeys(stripped);
			await targetConn.query(createTable);
			foreignKeys.push(...fks);
			finishSuccess(jobId, `创建表 ${name}`, doneRef);
		} catch (e) {
			if (isFatalConnectionError(e)) throw e;
			if (isDuplicateObjectError(e)) {
				finishSkip(jobId, "table", name, doneRef);
				continue;
			}
			finishFail(jobId, `FAIL table ${name}: ${errMessage(e)}`, doneRef);
		}
	}
	return "ok";
}

async function migrateViews(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	targetDb: string,
	viewNames: string[],
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	jobStore.setPhase(jobId, "views");
	let remaining = [...viewNames];
	for (let round = 1; round <= VIEW_MAX_ROUNDS && remaining.length > 0; round++) {
		const nextRemaining: string[] = [];
		for (const name of remaining) {
			if (cancelled(jobId)) return "cancelled";
			try {
				if (await objectExists(targetConn, targetDb, "view", name)) {
					finishSkip(jobId, "view", name, doneRef);
					continue;
				}
				const raw = await fetchCreateSql(sourceConn, "view", name);
				const {sql: stripped, changed} = stripDefiner(raw);
				if (changed) {
					jobLog(jobId, "info", `已剥离 DEFINER: view ${name}`);
				}
				await targetConn.query(stripped);
				finishSuccess(jobId, `创建视图 ${name}`, doneRef);
			} catch (e) {
				if (isFatalConnectionError(e)) throw e;
				if (isDuplicateObjectError(e)) {
					finishSkip(jobId, "view", name, doneRef);
					continue;
				}
				nextRemaining.push(name);
				jobLog(
					jobId,
					"warn",
					`视图 ${name} 第 ${round} 轮创建失败，将重试: ${errMessage(e)}`
				);
			}
		}
		remaining = nextRemaining;
	}
	for (const name of remaining) {
		if (cancelled(jobId)) return "cancelled";
		finishFail(jobId, `FAIL view ${name}: 依赖未满足（已重试 ${VIEW_MAX_ROUNDS} 轮）`, doneRef);
	}
	return "ok";
}

async function migrateNamedObjects(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	targetDb: string,
	type: "function" | "procedure" | "event",
	names: string[],
	phase: string,
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	jobStore.setPhase(jobId, phase);
	for (const name of names) {
		if (cancelled(jobId)) return "cancelled";
		try {
			if (await objectExists(targetConn, targetDb, type, name)) {
				finishSkip(jobId, type, name, doneRef);
				continue;
			}
			const raw = await fetchCreateSql(sourceConn, type, name);
			const {sql: stripped, changed} = stripDefiner(raw);
			if (changed) {
				jobLog(jobId, "info", `已剥离 DEFINER: ${type} ${name}`);
			}
			await targetConn.query(stripped);
			finishSuccess(jobId, `创建${type} ${name}`, doneRef);
		} catch (e) {
			if (isFatalConnectionError(e)) throw e;
			if (isDuplicateObjectError(e)) {
				finishSkip(jobId, type, name, doneRef);
				continue;
			}
			finishFail(jobId, `FAIL ${type} ${name}: ${errMessage(e)}`, doneRef);
		}
	}
	return "ok";
}

async function fetchTriggerTable(
	sourceConn: Connection,
	sourceDb: string,
	triggerName: string
): Promise<string | null> {
	const [rows] = await sourceConn.query<RowDataPacket[]>(
		`SELECT EVENT_OBJECT_TABLE AS tableName FROM INFORMATION_SCHEMA.TRIGGERS
		 WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? LIMIT 1`,
		[sourceDb, triggerName]
	);
	return rows[0]?.tableName != null ? String(rows[0].tableName) : null;
}

async function migrateTriggers(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	sourceDb: string,
	targetDb: string,
	names: string[],
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	jobStore.setPhase(jobId, "triggers");
	for (const name of names) {
		if (cancelled(jobId)) return "cancelled";
		try {
			if (await objectExists(targetConn, targetDb, "trigger", name)) {
				finishSkip(jobId, "trigger", name, doneRef);
				continue;
			}
			const baseTable = await fetchTriggerTable(sourceConn, sourceDb, name);
			if (!baseTable) {
				finishFail(jobId, `FAIL trigger ${name}: 源库未找到触发器`, doneRef);
				continue;
			}
			if (!(await targetHasTable(targetConn, targetDb, baseTable))) {
				finishFail(
					jobId,
					`FAIL trigger ${name}: 目标缺少基表 ${baseTable}`,
					doneRef
				);
				continue;
			}
			const raw = await fetchCreateSql(sourceConn, "trigger", name);
			const {sql: stripped, changed} = stripDefiner(raw);
			if (changed) {
				jobLog(jobId, "info", `已剥离 DEFINER: trigger ${name}`);
			}
			await targetConn.query(stripped);
			finishSuccess(jobId, `创建触发器 ${name}`, doneRef);
		} catch (e) {
			if (isFatalConnectionError(e)) throw e;
			if (isDuplicateObjectError(e)) {
				finishSkip(jobId, "trigger", name, doneRef);
				continue;
			}
			finishFail(jobId, `FAIL trigger ${name}: ${errMessage(e)}`, doneRef);
		}
	}
	return "ok";
}

async function applyForeignKeys(
	jobId: string,
	targetConn: Connection,
	foreignKeys: string[],
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	if (foreignKeys.length === 0) return "ok";
	jobStore.setPhase(jobId, "foreignKeys");
	doneRef.total += foreignKeys.length;
	jobStore.setProgress(jobId, doneRef.done, doneRef.total);
	for (const alterSql of foreignKeys) {
		if (cancelled(jobId)) return "cancelled";
		try {
			await targetConn.query(alterSql);
			finishSuccess(jobId, `外键已应用: ${alterSql.slice(0, 120)}`, doneRef);
		} catch (e) {
			if (isFatalConnectionError(e)) throw e;
			if (isDuplicateObjectError(e)) {
				jobLog(jobId, "skip", `SKIP existing foreignKey (${alterSql.slice(0, 80)}…)`);
				jobStore.bumpCount(jobId, "skip");
				bumpDone(jobId, doneRef);
				continue;
			}
			finishFail(jobId, `FAIL foreignKey: ${errMessage(e)}`, doneRef);
		}
	}
	return "ok";
}

async function insertIgnoreBatch(
	targetConn: Connection,
	table: string,
	rows: RowDataPacket[]
): Promise<number> {
	if (rows.length === 0) return 0;
	const cols = Object.keys(rows[0]);
	const colList = cols.map(quoteIdent).join(",");
	const placeholders = rows.map(() => `(${cols.map(() => "?").join(",")})`).join(",");
	const values: unknown[] = [];
	for (const row of rows) {
		for (const col of cols) values.push(serializeCellValue(row[col]));
	}
	const [result] = await targetConn.query<ResultSetHeader>(
		`INSERT IGNORE INTO ${quoteIdent(table)} (${colList}) VALUES ${placeholders}`,
		values
	);
	return result.affectedRows;
}

export async function fetchPrimaryKeyColumns(
	conn: Connection,
	database: string,
	table: string
): Promise<string[]> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT COLUMN_NAME AS name
		 FROM INFORMATION_SCHEMA.STATISTICS
		 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY'
		 ORDER BY SEQ_IN_INDEX`,
		[database, table]
	);
	return rows.map((r) => String(r.name));
}

export async function fetchTableColumnNames(
	conn: Connection,
	database: string,
	table: string,
	{excludeGenerated = false}: {excludeGenerated?: boolean} = {}
): Promise<string[]> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT COLUMN_NAME AS name
		 FROM INFORMATION_SCHEMA.COLUMNS
		 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
		 ${excludeGenerated ? "AND EXTRA NOT REGEXP '(VIRTUAL|STORED) GENERATED'" : ""}
		 ORDER BY ORDINAL_POSITION`,
		[database, table]
	);
	return rows.map((r) => String(r.name));
}

async function countTableRows(conn: Connection, table: string): Promise<number> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`
	);
	return Number(rows[0]?.cnt ?? 0);
}

async function fetchDataBatch(
	sourceConn: Connection,
	columns: string[],
	table: string,
	pkCols: string[],
	state: {offset: number; lastKey: unknown[] | null},
	limit: number
): Promise<RowDataPacket[]> {
	// SELECT * omits INVISIBLE columns, including potential pagination keys.
	const projection = columns.map(quoteIdent).join(",");
	const q = quoteIdent(table);
	if (pkCols.length > 0) {
		const order = pkCols.map(quoteIdent).join(",");
		if (!state.lastKey) {
			const [batch] = await sourceConn.query<RowDataPacket[]>(
				`SELECT ${projection} FROM ${q} ORDER BY ${order} LIMIT ?`,
				[limit]
			);
			return batch;
		}
		const tupleCols = `(${order})`;
		const tuplePlaceholders = `(${pkCols.map(() => "?").join(",")})`;
		const [batch] = await sourceConn.query<RowDataPacket[]>(
			`SELECT ${projection} FROM ${q} WHERE ${tupleCols} > ${tuplePlaceholders} ORDER BY ${order} LIMIT ?`,
			[...state.lastKey, limit]
		);
		return batch;
	}
	// No PK: OFFSET capped by caller via snapshot count.
	const [batch] = await sourceConn.query<RowDataPacket[]>(
		`SELECT ${projection} FROM ${q} LIMIT ? OFFSET ?`,
		[limit, state.offset]
	);
	return batch;
}

async function migrateTableData(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	sourceDb: string,
	targetDb: string,
	tables: {name: string; dataQuery?: string}[],
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	jobStore.setPhase(jobId, "data");
	await targetConn.query("SET FOREIGN_KEY_CHECKS=0");
	for (const t of tables) {
		const name = t.name;
		const dataQuery = t.dataQuery ? normalizeUserSql(t.dataQuery) || undefined : undefined;
		if (cancelled(jobId)) return "cancelled";
		try {
			if (!(await targetHasTable(targetConn, targetDb, name))) {
				finishFail(jobId, `FAIL data ${name}: 目标不存在表`, doneRef);
				continue;
			}

			const targetCols = await fetchTableColumnNames(targetConn, targetDb, name, {
				excludeGenerated: true
			});
			if (targetCols.length === 0) {
				finishFail(jobId, `FAIL data ${name}: 目标表无可写字段`, doneRef);
				continue;
			}

			let userLimit: number | null = null;
			let baseSql = "";
			let sourceKeysForMap: string[];
			if (dataQuery) {
				userLimit = parseUserLimit(dataQuery);
				baseSql = userLimit != null ? stripOuterLimit(dataQuery) : dataQuery;
				sourceKeysForMap = await probeQueryColumnNames(sourceConn, baseSql);
			} else {
				sourceKeysForMap = await fetchTableColumnNames(sourceConn, sourceDb, name);
			}
			const {mapped: mappedToTarget, extra: extraVsTarget} = intersectColumns(
				sourceKeysForMap,
				targetCols
			);
			if (mappedToTarget.length === 0) {
				finishFail(jobId, `FAIL data ${name}: 与目标表无共同可写字段`, doneRef);
				continue;
			}

			let read = 0;
			let copied = 0;
			let ignored = 0;
			let tableFailed = false;
			let loggedColumnExtras = false;
			let nextHeartbeat = DATA_HEARTBEAT_ROWS;

			const processBatch = async (batch: RowDataPacket[]): Promise<"ok" | "fail"> => {
				if (!loggedColumnExtras) {
					if (extraVsTarget.length > 0) {
						jobLog(
							jobId,
							"warn",
							`表 ${name} 已忽略目标表缺失或为生成列的源字段: ${extraVsTarget.join(", ")}`
						);
					}
					loggedColumnExtras = true;
				}

				const filtered = batch
					.map((row) => filterRowToColumns(row as Record<string, unknown>, targetCols))
					.filter((row) => Object.keys(row).length > 0);
				if (filtered.length === 0) {
					finishFail(jobId, `FAIL data ${name}: 与目标表无共同可写字段`, doneRef);
					return "fail";
				}

				let affected = 0;
				let attemptError: unknown = null;
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						affected = await insertIgnoreBatch(targetConn, name, filtered as RowDataPacket[]);
						attemptError = null;
						break;
					} catch (e) {
						attemptError = e;
						if (isFatalConnectionError(e)) throw e;
						if (attempt === 0) {
							jobLog(
								jobId,
								"warn",
								`表 ${name} 批次 read=${read} 失败，重试一次: ${errMessage(e)}`
							);
						}
					}
				}
				if (attemptError) {
					finishFail(
						jobId,
						`FAIL data ${name}: 批次失败 ${errMessage(attemptError)}`,
						doneRef
					);
					return "fail";
				}

				const skipped = batch.length - affected;
				if (skipped > 0) {
					ignored += skipped;
					jobLog(
						jobId,
						"warn",
						`表 ${name} 批次忽略 ${skipped} 行（INSERT IGNORE，read=${read}）`
					);
				}
				copied += affected;
				read += batch.length;
				return "ok";
			};

			if (dataQuery) {
				const cap = userLimit ?? Number.POSITIVE_INFINITY;
				jobLog(
					jobId,
					"info",
					`开始自定义查询复制表 ${name}${userLimit != null ? `，LIMIT ${userLimit}` : ""}`
				);

				while (read < cap) {
					if (cancelled(jobId)) return "cancelled";
					const batchSize = Math.min(
						DATA_BATCH_SIZE,
						Number.isFinite(cap) ? cap - read : DATA_BATCH_SIZE
					);
					if (batchSize <= 0) break;
					const {sql, params} = buildDataQueryBatchSql(baseSql, read, batchSize);
					const [batch] = await sourceConn.query<RowDataPacket[]>(sql, params);
					if (batch.length === 0) break;

					if ((await processBatch(batch)) === "fail") {
						tableFailed = true;
						break;
					}

					if (read >= nextHeartbeat) {
						const totalNote = userLimit != null ? `/${userLimit}` : "";
						jobLog(
							jobId,
							"info",
							`表 ${name} 进度：已读 ${read}${totalNote} 行，写入 ${copied} 行`
						);
						nextHeartbeat += DATA_HEARTBEAT_ROWS;
					}
				}
			} else {
				// Snapshot row count before writes. Prevents infinite loops when source===target and the
				// table has no unique key (INSERT IGNORE never dedupes; OFFSET keeps reading new rows).
				const snapshotCount = await countTableRows(sourceConn, name);
				const pkCols = await fetchPrimaryKeyColumns(sourceConn, sourceDb, name);
				const mode = pkCols.length > 0 ? `主键 ${pkCols.join(",")}` : "OFFSET（无主键）";
				jobLog(
					jobId,
					"info",
					`开始复制表 ${name}：快照 ${snapshotCount} 行，分页方式 ${mode}`
				);

				const state = {offset: 0, lastKey: null as unknown[] | null};

				while (read < snapshotCount) {
					if (cancelled(jobId)) return "cancelled";
					const limit = Math.min(DATA_BATCH_SIZE, snapshotCount - read);
					const batch = await fetchDataBatch(sourceConn, sourceKeysForMap, name, pkCols, state, limit);
					if (batch.length === 0) break;

					if ((await processBatch(batch)) === "fail") {
						tableFailed = true;
						break;
					}

					state.offset = read;
					if (pkCols.length > 0) {
						const last = batch[batch.length - 1];
						state.lastKey = pkCols.map((c) => last[c]);
					}

					if (read >= nextHeartbeat) {
						jobLog(
							jobId,
							"info",
							`表 ${name} 进度：已读 ${read}/${snapshotCount} 行，写入 ${copied} 行`
						);
						nextHeartbeat += DATA_HEARTBEAT_ROWS;
					}
				}
			}
			if (!tableFailed) {
				const ignoreNote = ignored > 0 ? `，忽略冲突 ${ignored} 行` : "";
				finishSuccess(
					jobId,
					`表数据 ${name}: 读取 ${read} 行，写入 ${copied} 行${ignoreNote}`,
					doneRef
				);
			}
		} catch (e) {
			if (isFatalConnectionError(e)) throw e;
			finishFail(jobId, `FAIL data ${name}: ${errMessage(e)}`, doneRef);
		}
	}
	try {
		await targetConn.query("SET FOREIGN_KEY_CHECKS=1");
	} catch {
		/* ignore restore errors */
	}
	return "ok";
}

/** Run existing migrate* pipeline for one DB pair. Connections must already be bound to those DBs. */
async function migrateMappingObjects(
	jobId: string,
	sourceConn: Connection,
	targetConn: Connection,
	sourceDb: string,
	targetDb: string,
	selection: MigrationSelection,
	doneRef: {done: number; total: number}
): Promise<"ok" | "cancelled"> {
	const foreignKeys: string[] = [];
	const schemaTables = selection.tables.filter((t) => t.migrateSchema).map((t) => t.name);
	const dataTables = selection.tables.filter((t) => t.migrateData);

	if (
		(await migrateTableSchemas(
			jobId,
			sourceConn,
			targetConn,
			targetDb,
			schemaTables,
			doneRef,
			foreignKeys
		)) === "cancelled"
	) {
		return "cancelled";
	}
	if (
		(await migrateViews(jobId, sourceConn, targetConn, targetDb, selection.views, doneRef)) ===
		"cancelled"
	) {
		return "cancelled";
	}
	if (
		(await migrateNamedObjects(
			jobId,
			sourceConn,
			targetConn,
			targetDb,
			"function",
			selection.functions,
			"functions",
			doneRef
		)) === "cancelled"
	) {
		return "cancelled";
	}
	if (
		(await migrateNamedObjects(
			jobId,
			sourceConn,
			targetConn,
			targetDb,
			"procedure",
			selection.procedures,
			"procedures",
			doneRef
		)) === "cancelled"
	) {
		return "cancelled";
	}
	if (
		(await migrateTriggers(
			jobId,
			sourceConn,
			targetConn,
			sourceDb,
			targetDb,
			selection.triggers,
			doneRef
		)) === "cancelled"
	) {
		return "cancelled";
	}
	if (
		(await migrateNamedObjects(
			jobId,
			sourceConn,
			targetConn,
			targetDb,
			"event",
			selection.events,
			"events",
			doneRef
		)) === "cancelled"
	) {
		return "cancelled";
	}
	if ((await applyForeignKeys(jobId, targetConn, foreignKeys, doneRef)) === "cancelled") {
		return "cancelled";
	}
	if (
		(await migrateTableData(
			jobId,
			sourceConn,
			targetConn,
			sourceDb,
			targetDb,
			dataTables,
			doneRef
		)) === "cancelled"
	) {
		return "cancelled";
	}
	return "ok";
}

/**
 * Fire-and-forget async migration runner over multiple DB mappings.
 * Updates migrateJobStore for status/logs/counts. Never logs passwords.
 */
export function startMigrationJob(
	jobId: string,
	source: MysqlServerConfig,
	target: MysqlServerConfig,
	mappings: DbMapping[]
): void {
	void (async () => {
		jobStore.markRunning(jobId);
		activeLogPrefix = "";

		let serverSourceConn: Connection | null = null;
		let serverTargetConn: Connection | null = null;
		try {
			serverSourceConn = await mysql.createConnection(toServerPoolOptions(source));
			serverTargetConn = await mysql.createConnection(toServerPoolOptions(target));

			const missingTargetNames: string[] = [];
			for (const m of mappings) {
				if (!(await databaseExists(serverTargetConn, m.targetDatabase))) {
					missingTargetNames.push(m.targetDatabase);
				}
			}
			const createDbCount = countUniqueMissingTargets(missingTargetNames);

			const doneRef = {done: 0, total: computeMappingsWorkTotal(mappings, createDbCount)};
			jobStore.setProgress(jobId, 0, doneRef.total);
			jobLog(
				jobId,
				"info",
				`开始迁移 ${source.host} → ${target.host}，共 ${mappings.length} 个库映射` +
					(createDbCount ? `（将创建 ${createDbCount} 个目标库）` : "")
			);

			for (let i = 0; i < mappings.length; i++) {
				const m = mappings[i];
				if (cancelled(jobId)) return;

				activeLogPrefix = `[${m.sourceDatabase}→${m.targetDatabase}] `;
				jobLog(jobId, "info", "开始库映射迁移");

				const createResult = await ensureTargetDatabase(
					jobId,
					serverSourceConn,
					serverTargetConn,
					m.sourceDatabase,
					m.targetDatabase,
					doneRef
				);
				if (createResult === "cancelled") return;
				if (createResult === "fail") {
					const skipUnits = computeWorkTotal(m.selection);
					if (skipUnits > 0) {
						jobLog(jobId, "warn", `建库失败，跳过该映射的 ${skipUnits} 个对象迁移单位`);
						doneRef.done += skipUnits;
						jobStore.setProgress(jobId, doneRef.done, doneRef.total);
					}
					continue;
				}

				let sourceDbConn: Connection | null = null;
				let targetDbConn: Connection | null = null;
				try {
					const srcCfg = withDatabase(source, m.sourceDatabase);
					const tgtCfg = withDatabase(target, m.targetDatabase);
					sourceDbConn = await createConnection(srcCfg);
					targetDbConn = await createConnection(tgtCfg);

					let selection = m.selection;
					if (isSameMysqlDatabase(srcCfg, tgtCfg)) {
						const dataNames = selection.tables
							.filter((t) => t.migrateData)
							.map((t) => t.name);
						if (dataNames.length > 0) {
							for (const name of dataNames) {
								jobLog(
									jobId,
									"warn",
									`跳过表数据 ${name}：源与目标为同一库，迁入会读到刚写入的行导致死循环`
								);
								jobStore.bumpCount(jobId, "skip");
								bumpDone(jobId, doneRef);
							}
							selection = {
								...selection,
								tables: selection.tables.map((t) =>
									t.migrateData ? {...t, migrateData: false} : t
								)
							};
						}
					}

					if (
						(await migrateMappingObjects(
							jobId,
							sourceDbConn,
							targetDbConn,
							m.sourceDatabase,
							m.targetDatabase,
							selection,
							doneRef
						)) === "cancelled"
					) {
						return;
					}
				} finally {
					await sourceDbConn?.end().catch(() => undefined);
					await targetDbConn?.end().catch(() => undefined);
				}
			}

			activeLogPrefix = "";
			if (jobStore.isCancelRequested(jobId)) {
				jobStore.markCancelled(jobId);
				jobLog(jobId, "warn", "任务已取消");
				return;
			}
			jobStore.markCompleted(jobId);
			jobLog(jobId, "success", "迁移完成");
		} catch (e) {
			activeLogPrefix = "";
			const msg = errMessage(e);
			jobLog(jobId, "error", msg);
			jobStore.markFailed(jobId, msg);
		} finally {
			activeLogPrefix = "";
			await serverSourceConn?.end().catch(() => undefined);
			await serverTargetConn?.end().catch(() => undefined);
		}
	})();
}
