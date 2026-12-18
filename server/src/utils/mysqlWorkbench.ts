import {createHash, randomBytes} from "node:crypto";
import type {Connection as RawConnection, FieldPacket, ResultSetHeader, RowDataPacket} from "mysql2";
import mysql, {type Connection} from "mysql2/promise";
import nodeSqlParser from "node-sql-parser";
import type {DatabaseAutomaticQueryPage, DatabaseCell, DatabaseQueryRefresh, DatabaseQueryReplay, DatabaseQueryResult, DatabaseResultSet,
	DatabaseSqlRange, DatabaseStatementProgress, DatabaseTarget} from "../../../shared/databaseManager.js";
import {databaseDdlBusyMessage} from "../../../shared/databaseManager.js";
import {getDatabaseCredentials} from "./mysqlConnStore.js";
import {openManagerConnection, type MysqlCredentials} from "./mysqlManagerConnection.js";
import {requireVaultUnlocked} from "./vaultService.js";
import {isUserKeyEnabled} from "./vaultDb.js";
import {hasVaultSession} from "./vaultSession.js";
import {automaticQueryLimit, MysqlQueryBatch, MysqlQuerySyntaxError, type MysqlTableChange} from "./mysqlQueryBatch.js";
import {MysqlQueryResults, type ResultReplay} from "./mysqlQueryResults.js";
import {MysqlCellTexts} from "./mysqlCellTexts.js";
import {editableColumnTypes, isPersistentTable, MysqlRowEdits, transactionSettings, type MysqlRowSource} from "./mysqlRowEdits.js";
import {tableSchema} from "./mysqlTableSchema.js";
import {ddlCacheSeconds, ddlError, readMysqlDdl, readMysqlDdlContext, type MysqlDdlContext,
	type MysqlDdlMetadata} from "./mysqlDdlReader.js";

export function databaseError(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
}

export class MysqlQuerySessionClosed extends Error {
	readonly statusCode = 409;

	constructor() {
		super("会话已断开，未提交的事务已回滚");
	}
}

const parser = new nodeSqlParser.Parser();
export const mysqlReadFunctions = new Set(("ABS ACOS ASCII ASIN ATAN AVG BIN BIT_COUNT CAST CEIL CEILING CHAR CHAR_LENGTH COALESCE CONCAT CONCAT_WS " +
	"CONVERT COS COUNT CRC32 CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER CURDATE CURTIME DATABASE DATE DATE_ADD DATE_DIFF DATE_FORMAT EXISTS " +
	"DATE_SUB DATEDIFF DAY DAYOFMONTH DAYOFWEEK DAYOFYEAR EXP EXTRACT FLOOR FROM_UNIXTIME GREATEST GROUP_CONCAT HEX HOUR IF IFNULL " +
	"JSON_ARRAY JSON_ARRAYAGG JSON_CONTAINS JSON_EXTRACT JSON_LENGTH JSON_OBJECT JSON_OBJECTAGG JSON_UNQUOTE LCASE LEAST LEFT LENGTH " +
	"LN LOCATE LOG LOWER LPAD LTRIM MAX MD5 MIN MINUTE MOD MONTH NOW NULLIF OCTET_LENGTH POW POWER QUARTER RADIANS RAND REPLACE " +
	"REVERSE RIGHT ROUND ROW_NUMBER RPAD RTRIM SECOND SHA SHA1 SHA2 SIGN SIN SQRT STDDEV SUBSTR SUBSTRING SUBSTRING_INDEX SUM TAN RANK DENSE_RANK LAG LEAD " +
	"TIMESTAMP TIMESTAMPADD TIMESTAMPDIFF TRIM TRUNCATE UCASE UNHEX UNIX_TIMESTAMP UPPER UTC_DATE UTC_TIME UTC_TIMESTAMP VERSION WEEK YEAR").split(" "));

function queryNodesAreReadOnly(value: unknown): boolean {
	if (!value || typeof value !== "object") return true;
	const node = value as Record<string, unknown>;
	if (node.locking_read || (node.into as {position?: unknown} | undefined)?.position ||
		["assign", "insert", "update", "delete", "replace", "create", "alter", "drop", "set", "call"].includes(String(node.type)) ||
		node.operator === ":=") return false;
	if (node.type === "function" || node.type === "aggr_func" || node.type === "window_func") {
		const parts = typeof node.name === "string" ? [{value: node.name}] : (node.name as {name?: {value?: string}[]} | undefined)?.name;
		if (!parts || parts.length !== 1 || !mysqlReadFunctions.has(parts[0]?.value?.toUpperCase() ?? "")) return false;
	}
	return Object.values(node).every(queryNodesAreReadOnly);
}

const executableComment = /\/\*[!]|\/\*M!/i;

function readOnlyStatement(sql: string) {
	if (executableComment.test(sql)) return undefined;
	try {
		const ast = parser.astify(sql, {database: "MySQL"});
		const statement = Array.isArray(ast) ? ast.length === 1 ? ast[0] : undefined : ast;
		if (statement && ["select", "show", "desc", "describe", "explain"].includes(statement.type) &&
			queryNodesAreReadOnly(statement)) {
			const explain = statement as unknown as {type: string; expr?: {type: string}; analyze?: unknown};
			if (explain.type !== "explain" || (!explain.analyze && explain.expr?.type === "select")) return statement;
		}
	} catch {
		// Fail closed for grammar the parser cannot verify.
	}
	return undefined;
}

export function assertReadOnlySql(sql: string): void {
	if (executableComment.test(sql)) databaseError(403, "只读连接不允许使用可执行 SQL 注释");
	if (!readOnlyStatement(sql)) databaseError(403, "只读连接仅允许可验证的查询和元数据查看");
}

function usesSessionVariables(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const node = value as Record<string, unknown>;
	return node.type === "var" || Object.values(node).some(usesSessionVariables);
}

function containsIndirectSource(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const {type} = value as {type?: string};
	return type === "select" || type === "aggr_func" || type === "window_func" ||
		Object.values(value).some(containsIndirectSource);
}

type Session = {
	id: string;
	generation: symbol;
	fingerprint: string;
	conn: Promise<Connection>;
	defaultDatabase?: string;
	ddlContext?: MysqlDdlContext;
	ddlSessionId: string;
	readOnly: boolean;
	sessionReadOnly?: boolean;
	manual: boolean;
	busy: boolean;
	metadataRead?: Promise<void>;
	pending: boolean;
	queryConfigured?: boolean;
	ansiQuotes?: boolean;
	transactionMayBeOverridden?: boolean;
	reconnectUnsafe?: boolean;
	temporaryTables?: Set<string>;
	temporaryTablesUncertain?: boolean;
	creatingTemporary?: MysqlTableChange["tables"][number];
	temporaryDdl?: Map<string, {data: MysqlDdlMetadata; expiresAt: number}>;
	touched: number;
};

export type GuardedMysqlStatement = {
	sql: string;
	summary: string;
	autoLimit?: number;
	check?: () => Promise<void>;
	completed?: () => Promise<void> | void;
};

export type MysqlQueryGuard = {
	existingSession: boolean;
	verify: () => void;
	prepare: (conn: Connection) => Promise<GuardedMysqlStatement[]>;
};

type DriverConnection = RawConnection & {serverStatus: number};
export const driverConnection = (conn: Connection) => (conn as Connection & {connection: DriverConnection}).connection;
export const inTransactionFlag = 1;
export const autocommitFlag = 2;
export const readOnlyTransactionFlag = 0x2000;
export const noBackslashEscapesFlag = 512;
export const isReadOnlyTransaction = (status: number, sessionReadOnly = false) =>
	status & inTransactionFlag ? Boolean(status & readOnlyTransactionFlag) : sessionReadOnly;
const mcpBatchTimeoutMs = 25_000;
const sessionIdleMs = 300_000;
const statementLimit = 100;
const maxColumns = 256;
const maxResultsPerStatement = 16;
const mcpQueryLimit = 1000;
const mcpPreviewSize = 25;
const structureCommands = new Set(["ALTER", "CREATE", "DROP", "RENAME", "TRUNCATE"]);
const hasAnsiQuotes = (mode: string) => mode.split(",").includes("ANSI_QUOTES");
const temporaryTableKey = (database: string, table: string, caseMode: number) =>
	JSON.stringify(caseMode ? [database.toLowerCase(), table.toLowerCase()] : [database, table]);
const connectionFingerprint = (cfg: MysqlCredentials) => createHash("sha256").update(JSON.stringify(cfg)).digest("hex");

async function queryEnvironment(conn: Connection): Promise<{database?: string; sqlMode: string}> {
	const [rows] = await conn.query<RowDataPacket[]>("SELECT DATABASE() AS db, @@SESSION.sql_mode AS sqlMode");
	return {database: rows[0]?.db ?? undefined, sqlMode: rows[0]?.sqlMode ?? ""};
}

async function updateTemporaryTables(conn: Connection, entry: Session, change: MysqlTableChange) {
	if (change.kind === "drop" && !entry.temporaryTables?.size) return;
	try {
		const [rows] = await conn.query<RowDataPacket[]>("SELECT DATABASE() AS db, @@lower_case_table_names AS caseMode");
		const {db, caseMode} = rows[0]!;
		for (const table of change.tables) {
			const database = table.database ?? db;
			if (typeof database !== "string") continue;
			const key = temporaryTableKey(database, table.table, Number(caseMode));
			entry.temporaryDdl?.delete(key);
			if (change.kind === "create") (entry.temporaryTables ??= new Set()).add(key);
			else entry.temporaryTables?.delete(key);
		}
	} catch {
		// Metadata tracking must not change the result of a statement already executed by MySQL.
	}
}

function errorMessage(error: unknown): string {
	const mysql = error as {message?: string; sqlMessage?: string} | null;
	return mysql?.sqlMessage || mysql?.message || "执行 SQL 失败";
}

function credentialAlternatives(values: readonly (string | undefined)[]): string {
	const variants = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string" || !value) continue;
		variants.add(value);
		variants.add(JSON.stringify(value).slice(1, -1));
		variants.add(mysql.escape(value).slice(1, -1));
		if (value.trim()) variants.add(value.trim());
	}
	return [...variants].sort((a, b) => b.length - a.length)
		.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

export function mcpMysqlErrorMessage(error: unknown, cfg: MysqlCredentials): string {
	const code = (error as {code?: unknown} | null)?.code;
	const message = errorMessage(error);
	const detail = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,70}$/.test(code) && !message.includes(code)
		? `${code}: ${message}` : message;
	const secrets = credentialAlternatives([cfg.password, cfg.sshSecret, cfg.transport?.ca,
		cfg.transport?.serverPublicKey, cfg.transport?.ssh?.fingerprint]);
	const accounts = credentialAlternatives([cfg.user, cfg.transport?.ssh?.user]);
	const redactions = [secrets, accounts && `(?<![\\p{L}\\p{N}_$])(?:${accounts})(?![\\p{L}\\p{N}_$])`].filter(Boolean);
	return redactions.length ? detail.replace(new RegExp(redactions.join("|"), "gu"), "[REDACTED]") : detail;
}

export class MysqlWorkbench {
	constructor(private readonly guarded = false, private readonly structureChanged?: (connectionId: string) => void) {}

	private sessions = new Map<string, Session>();
	private closedTemporaryTables = new Map<string, {id: string; tables: Set<string>}>();
	private results = new MysqlQueryResults();
	readonly cellTexts = new MysqlCellTexts();
	readonly rowEdits = new MysqlRowEdits();
	private sweep = setInterval(() => {
		if (!this.sessions.size && !this.results.hasBatches && !this.cellTexts.hasEntries && !this.rowEdits.hasEntries) return;
		const locked = isUserKeyEnabled() && !hasVaultSession();
		this.results.sweep(locked);
		this.cellTexts.sweep(locked);
		this.rowEdits.sweep(locked);
		const now = Date.now();
		for (const [key, entry] of this.sessions) {
			if (locked || (!entry.busy && now - entry.touched > sessionIdleMs)) this.drop(key, entry);
			else if (entry.temporaryDdl) {
				for (const [table, cached] of entry.temporaryDdl) if (cached.expiresAt <= now) entry.temporaryDdl.delete(table);
			}
		}
	}, 5_000).unref();

	private drop(key: string, entry: Session): void {
		if (this.sessions.get(key) === entry) {
			this.sessions.delete(key);
			if (entry.temporaryTables?.size) this.closedTemporaryTables.set(key, {
				id: entry.id, tables: entry.temporaryTables
			});
			if (this.closedTemporaryTables.size > 32) this.closedTemporaryTables.delete(this.closedTemporaryTables.keys().next().value!);
		}
		this.rowEdits.forget(entry.id, key);
		void entry.conn.then((conn) => conn.destroy(), () => {});
	}

	private assertCurrentSession(key: string, entry: Session): void {
		if (this.sessions.get(key) !== entry) databaseError(409, "查询会话已关闭");
	}

	ddlContext(id: string, key: string | undefined): {live: boolean; context?: MysqlDdlContext} {
		const entry = key ? this.sessions.get(key) : undefined;
		if (entry && entry.id !== id) databaseError(404, "查询会话不存在");
		return {live: Boolean(entry), context: entry?.ddlContext};
	}

	async sessionDdl(target: DatabaseTarget, key: string, caseMode: number, sourceSession?: string, temporaryOnly = false): Promise<MysqlDdlMetadata | undefined> {
		const entry = this.sessions.get(key);
		if (entry && entry.id !== target.connectionId) databaseError(404, "查询会话不存在");
		if (sourceSession && entry?.ddlSessionId !== sourceSession) throw ddlError();
		if (!entry) return undefined;
		const tableKey = temporaryTableKey(target.database, target.table, caseMode);
		const knownTemporary = entry.temporaryTables?.has(tableKey) ?? false;
		const creating = entry.creatingTemporary;
		const pendingTemporary = creating && temporaryTableKey(creating.database ?? entry.ddlContext?.database ?? target.database,
			creating.table, caseMode) === tableKey;
		if (!sourceSession && !knownTemporary && !entry.temporaryTablesUncertain && !pendingTemporary && !temporaryOnly) return undefined;
		if (entry.busy) {
			const cached = entry.temporaryDdl?.get(tableKey);
			if (cached && cached.expiresAt > Date.now()) return cached.data;
			entry.temporaryDdl?.delete(tableKey);
			throw ddlError(databaseDdlBusyMessage, 409);
		}
		return this.use(target.connectionId, key, async (conn, current) => {
			if (current !== entry) throw ddlError();
			const data = await readMysqlDdl(conn, target, caseMode, temporaryOnly || (knownTemporary && !entry.temporaryTablesUncertain));
			this.assertCurrentSession(key, current);
			if (data.definition.kind !== "temporary") {
				current.temporaryTables?.delete(tableKey);
				current.temporaryDdl?.delete(tableKey);
				return undefined;
			}
			data.definition.sourceSession = current.ddlSessionId;
			(current.temporaryTables ??= new Set()).add(tableKey);
			(current.temporaryDdl ??= new Map()).set(tableKey, {data, expiresAt: Date.now() + ddlCacheSeconds * 1000});
			return data;
		}, undefined, true, true);
	}

	wasTemporaryTable(id: string, key: string, database: string, table: string, caseMode: number): boolean {
		const entry = this.closedTemporaryTables.get(key);
		return entry?.id === id && entry.tables.has(temporaryTableKey(database, table, caseMode));
	}

	forget(id: string): void {
		this.results.forget(id);
		this.cellTexts.forget(id);
		this.rowEdits.forget(id);
		for (const [key, entry] of this.sessions) if (entry.id === id) this.drop(key, entry);
		for (const [key, entry] of this.closedTemporaryTables) if (entry.id === id) this.closedTemporaryTables.delete(key);
	}

	close(): void {
		clearInterval(this.sweep);
		this.results.clear();
		this.cellTexts.sweep(true);
		this.rowEdits.sweep(true);
		for (const [key, entry] of this.sessions) this.drop(key, entry);
		this.closedTemporaryTables.clear();
	}

	release(id: string, key: string): void {
		this.results.release(id, key);
		this.cellTexts.forget(id, key);
		this.rowEdits.forget(id, key);
		const entry = this.sessions.get(key);
		if (entry?.id === id) this.drop(key, entry);
		if (this.closedTemporaryTables.get(key)?.id === id) this.closedTemporaryTables.delete(key);
	}

	async use<T>(id: string, key: string, run: (conn: Connection, entry: Session, describeError: (error: unknown) => string) => Promise<T>,
		database?: string, existingOnly = false, passiveMetadata = false): Promise<T> {
		const cfg = getDatabaseCredentials(id);
		const describeError = this.guarded ? (error: unknown) => mcpMysqlErrorMessage(error, cfg) : errorMessage;
		const fingerprint = connectionFingerprint(cfg);
		let entry = this.sessions.get(key);
		if (entry?.id && entry.id !== id) databaseError(404, "查询会话不存在");
		if (entry && fingerprint !== entry.fingerprint) {
			this.drop(key, entry);
			entry = undefined;
		}
		if (entry?.metadataRead && !passiveMetadata) {
			await entry.metadataRead;
			return this.use(id, key, run, database, existingOnly);
		}
		if (entry?.busy) databaseError(409, "此标签有正在执行的操作");
		if (!entry) {
			if (existingOnly) throw new MysqlQuerySessionClosed();
			if (this.sessions.size >= 32) databaseError(429, "打开的数据库会话过多，请关闭闲置标签");
			const readOnly = Boolean(cfg.settings?.readOnly);
			const manual = cfg.settings?.transaction === "manual";
			const conn = openManagerConnection(cfg, database).then(async (connection) => {
				try {
					if (manual) await connection.query("SET SESSION autocommit = 0");
					if (readOnly || this.guarded) {
						// Keep the SQL parser and the MySQL quote/escape rules consistent.
						const [rows] = await connection.query<RowDataPacket[]>("SELECT @@SESSION.sql_mode AS sqlMode");
						const original = String(rows[0]?.sqlMode ?? "");
						const normalized = original.split(",").filter((value) =>
							value !== "ANSI_QUOTES" && value !== "NO_BACKSLASH_ESCAPES" &&
							(!this.guarded || !["ANSI", "DB2", "MAXDB", "MSSQL", "ORACLE", "POSTGRESQL"].includes(value))).join(",");
						if (original !== normalized) await connection.execute("SET SESSION sql_mode = ?", [normalized]);
					}
					return connection;
				} catch (error) {
					connection.destroy();
					throw error;
				}
			});
			entry = {id, generation: Symbol(), ddlSessionId: randomBytes(16).toString("hex"), fingerprint, conn,
				readOnly, manual, busy: false, pending: false, touched: Date.now(), defaultDatabase: database};
			this.closedTemporaryTables.delete(key);
			this.sessions.set(key, entry);
			const created = entry;
			void conn.then((connection) => {
				connection.once("end", () => this.drop(key, created));
				connection.on("error", () => this.drop(key, created));
			}, () => this.drop(key, created));
		}
		entry.busy = true;
		let finishMetadata: (() => void) | undefined;
		if (passiveMetadata) entry.metadataRead = new Promise<void>((resolve) => {finishMetadata = resolve;});
		try {
			const conn = await entry.conn;
			this.assertCurrentSession(key, entry);
			requireVaultUnlocked();
			if (database && entry.defaultDatabase !== database) {
				await conn.query("USE " + mysql.escapeId(database, true));
				entry.defaultDatabase = database;
				if (entry.ddlContext) entry.ddlContext.database = database;
				this.assertCurrentSession(key, entry);
			}
			return await run(conn, entry, describeError);
		} catch (error) {
			if (this.guarded) throw new Error(describeError(error));
			if (existingOnly && this.sessions.get(key) !== entry) throw new MysqlQuerySessionClosed();
			throw error;
		} finally {
			entry.busy = false;
			entry.touched = Date.now();
			if (finishMetadata) {
				entry.metadataRead = undefined;
				finishMetadata();
			}
		}
	}

	private async configureQuerySession(conn: Connection, entry: Session): Promise<void> {
		if (entry.queryConfigured) return;
		const [variables] = await conn.query<RowDataPacket[]>(`SHOW SESSION VARIABLES WHERE Variable_name IN
					('sql_mode', 'session_track_system_variables', 'transaction_read_only', 'tx_read_only')`);
		const values = new Map(variables.map(({Variable_name, Value}) => [String(Variable_name).toLowerCase(), String(Value)]));
		const readOnlyVariable = values.has("transaction_read_only") ? "transaction_read_only" : "tx_read_only";
		const tracked = (values.get("session_track_system_variables") ?? "").split(",").filter(Boolean);
		const track = new Set([...tracked, "sql_mode"]);
		if (!this.guarded && values.has(readOnlyVariable)) track.add(readOnlyVariable);
		// Covers SELECT syntax that cannot be rewritten without changing its meaning.
		await conn.query(`SET SESSION sql_select_limit = ${this.guarded ? mcpQueryLimit : automaticQueryLimit}, session_track_system_variables = ?`,
			[track.has("*") ? "*" : [...track].join(",")]);
		entry.ansiQuotes = hasAnsiQuotes(values.get("sql_mode") ?? "");
		entry.sessionReadOnly = values.get(readOnlyVariable) === "ON";
		if (!this.guarded) entry.ddlContext = await readMysqlDdlContext(conn).catch(() => undefined);
		entry.queryConfigured = true;
	}

	query(id: string, key: string, text: string, database?: string, guard?: MysqlQueryGuard,
		onStatement?: (progress: DatabaseStatementProgress) => void): Promise<DatabaseQueryResult> {
		return this.use(id, key, async (conn, entry, describeError) => {
			await this.configureQuerySession(conn, entry);
			const start = Date.now();
			const planned = guard ? await guard.prepare(conn) : undefined;
			this.assertCurrentSession(key, entry);
			if (planned && entry.readOnly) {
				for (const statement of planned) assertReadOnlySql(statement.sql);
			}
			const reader = new MysqlQueryBatch(text);
			const batch = this.results.start(id, key);
			this.cellTexts.forget(id, key);
			this.rowEdits.forget(id, key);
			const raw = driverConnection(conn);
			let environment: Awaited<ReturnType<typeof queryEnvironment>> | undefined;
			for (let statement = 1; ; statement++) {
				let summary = "SQL 解析";
				let sqlPreview: string | undefined;
				let location: DatabaseSqlRange | undefined;
				let statementStart: number | undefined;
				const report = (status: DatabaseStatementProgress["status"], message?: string) => {
					if (!onStatement || !location) return;
					onStatement({statement, from: location.from, to: location.to, status, message,
						elapsedMs: statementStart === undefined ? undefined : performance.now() - statementStart});
				};
				const firstResult = batch.results.length;
				try {
					const checked = planned?.[statement - 1];
					const noBackslashEscapes = Boolean(raw.serverStatus & noBackslashEscapesFlag);
					const scanned = planned ? undefined : reader.next(noBackslashEscapes, entry.ansiQuotes);
					const next = planned ? checked : scanned;
					if (!next) break;
					location = scanned;
					summary = next.summary;
					sqlPreview = !this.guarded ? scanned?.originalSql : undefined;
					if (statement > statementLimit) databaseError(400, `单次最多执行 ${statementLimit} 条语句`);
					const repeatable = scanned && readOnlyStatement(scanned.sql);
					if (entry.readOnly && !planned && !repeatable) assertReadOnlySql(next.sql);
					if (scanned && !repeatable) {
						environment = undefined;
						this.results.clearResultQueries(batch);
						this.results.clearEdits(batch);
						this.rowEdits.forget(id, key);
						// Session settings and stored routines can change the isolation of the next transaction.
						if (!/^\s*(?:START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(next.sql)) {
							entry.transactionMayBeOverridden = true;
							if (!/^\s*USE\b/i.test(next.sql)) entry.reconnectUnsafe = true;
						}
					}
					if (guard) {
						await checked?.check?.();
						guard.verify();
					}
					this.assertCurrentSession(key, entry);
					const remaining = this.guarded ? mcpBatchTimeoutMs - (Date.now() - start) : undefined;
					if (remaining !== undefined && remaining <= 0) databaseError(408, "达到批次执行时限，当前语句尚未执行");
					requireVaultUnlocked();
					const replayable = !this.guarded && repeatable && scanned && !noBackslashEscapes && !entry.ansiQuotes;
					if (replayable) environment ??= await queryEnvironment(conn);
					if (onStatement) {
						statementStart = performance.now();
						report("running");
					}
					const opaque = !this.guarded && scanned && (scanned.command === "CALL" || scanned.command === "EXECUTE" || executableComment.test(scanned.sql));
					if (opaque) entry.temporaryTablesUncertain = true;
					if (scanned?.tableChange?.kind === "create") entry.creatingTemporary = scanned.tableChange.tables[0];
					await executeSql(conn, entry, this.results, batch, {
						statement, summary, sql: sqlPreview, autoLimit: next.autoLimit
					}, next.sql, this.cellTexts, this.guarded ? undefined : this.rowEdits, remaining);
					if (scanned && !this.guarded && (opaque || structureCommands.has(scanned.command))) {
						entry.temporaryDdl?.clear();
						this.structureChanged?.(id);
					}
					report("done");
					if (scanned?.tableChange) await updateTemporaryTables(conn, entry, scanned.tableChange);
					if (scanned && !this.guarded && (opaque || scanned.command === "USE" || scanned.command === "SET")) {
						entry.ddlContext = await readMysqlDdlContext(conn).catch(() => undefined);
					}
					if (scanned?.command === "ALTER" && entry.temporaryTables?.size) entry.temporaryTablesUncertain = true;
					if (replayable && environment) {
						this.results.setResultQuery(batch, firstResult, scanned.originalSql, Boolean(scanned.sqlAtOffset), {
							...environment, session: entry.generation, fingerprint: entry.fingerprint,
							canReconnect: !(raw.serverStatus & inTransactionFlag) && !entry.manual && !entry.reconnectUnsafe &&
								!entry.temporaryTables?.size && !usesSessionVariables(repeatable),
						});
					}
					if (checked?.completed) await checked.completed();
				} catch (error) {
					const failure = error as {statusCode?: number; disconnected?: boolean} | null;
					if (error instanceof MysqlQuerySyntaxError) location = error;
					const message = describeError(error);
					report("error", message);
					if (failure?.disconnected) this.drop(key, entry);
					if (statement === 1 && failure?.statusCode === 403) {
						this.results.release(id, key);
						throw error;
					}
					this.results.addResult(batch, {statement, part: batch.results.length - firstResult + 1,
						summary, sql: sqlPreview, error: message});
					break;
				} finally {
					entry.creatingTemporary = undefined;
				}
			}
			// The script may have used USE. The next run starts with the console's chosen schema.
			if (!entry.readOnly) entry.defaultDatabase = undefined;
			const results = this.results.complete(batch, this.guarded ? mcpPreviewSize : undefined);
			const readOnly = !this.guarded && (entry.readOnly || isReadOnlyTransaction(raw.serverStatus, entry.sessionReadOnly));
			entry.pending = this.sessions.get(key) === entry && Boolean(raw.serverStatus & inTransactionFlag);
			return {batchId: batch.id, results, elapsedMs: Date.now() - start, pendingTransaction: entry.pending,
				...(readOnly ? {readOnly} : {})};
		}, database, guard?.existingSession);
	}

	page(id: string, key: string, batchId: string, index: number, page: number, size: number, includeColumns = false) {
		const result = this.results.page(id, key, batchId, index, page, size, includeColumns);
		if (!result) databaseError(404, "查询结果已过期或已清除，请重新执行");
		return result;
	}

	private async useResultQuery<T>(id: string, key: string, batchId: string, index: number, replay: ResultReplay,
		run: (conn: Connection, entry: Session) => Promise<T>): Promise<T> {
		const context = this.results.queryContext(id, key, batchId, index, replay);
		if (!context) databaseError(409, "当前结果已过期或不支持重新查询，请重新执行查询");
		const runInSession = (existingOnly: boolean) => this.use(id, key, async (conn, entry) => {
			if (entry.generation !== context.session) {
				if (entry.pending || entry.reconnectUnsafe || entry.temporaryTables?.size || (driverConnection(conn).serverStatus & inTransactionFlag)) {
					databaseError(409, "当前会话环境已变更，请重新执行查询");
				}
				if (!context.canReconnect) databaseError(409, "原查询依赖已断开的会话，请重新执行查询");
				if (entry.fingerprint !== context.fingerprint) databaseError(409, "数据库连接配置已变更，请重新执行查询");
				await this.configureQuerySession(conn, entry);
				const current = await queryEnvironment(conn);
				if (current.database !== context.database || current.sqlMode !== context.sqlMode) {
					databaseError(409, "新会话的默认数据库或 SQL 模式与原查询不同，请重新执行查询");
				}
			}
			return run(conn, entry);
		}, existingOnly ? undefined : context.database, existingOnly);
		try {
			return await runInSession(true);
		} catch (error) {
			if (!(error instanceof MysqlQuerySessionClosed)) throw error;
		}
		if (this.results.queryContext(id, key, batchId, index, replay) !== context) {
			databaseError(409, "当前结果已过期或已清除，请重新执行查询");
		}
		if (!context.canReconnect) databaseError(409, "原查询依赖已断开的会话，请重新执行查询");
		if (connectionFingerprint(getDatabaseCredentials(id)) !== context.fingerprint) {
			databaseError(409, "数据库连接配置已变更，请重新执行查询");
		}
		return runInSession(false);
	}

	refreshResult(id: string, batchId: string, replay: DatabaseQueryReplay): Promise<DatabaseQueryRefresh> {
		const {session: key, index, page} = replay;
		return this.useResultQuery(id, key, batchId, index, replay, async (conn, entry) => {
			const start = Date.now();
			const refreshed = await this.results.refresh(id, key, batchId, index, page, replay, (batch, sql, {statement, autoLimit, readOnly}) =>
				executeSql(conn, entry, this.results, batch, {statement, summary: "", autoLimit, readOnly}, sql, this.cellTexts, this.rowEdits));
			if (!refreshed) databaseError(409, "当前结果已过期、超出缓存上限或不支持刷新，请重新执行查询");
			entry.pending = Boolean(driverConnection(conn).serverStatus & inTransactionFlag);
			return {...refreshed, elapsedMs: Date.now() - start, pendingTransaction: entry.pending};
		});
	}

	automaticPage(id: string, batchId: string, replay: DatabaseQueryReplay): Promise<DatabaseAutomaticQueryPage> {
		const {session: key, index, page} = replay;
		return this.useResultQuery(id, key, batchId, index, replay, async (conn, entry) => {
			const pageResult = await this.results.automaticPage(id, key, batchId, index, page, replay, async (batch, sql, {statement, summary, readOnly, updateDeniedColumns}) => {
				try {
					await executeSql(conn, entry, this.results, batch, {statement, summary, readOnly, updateDeniedColumns},
						sql, this.cellTexts, this.guarded ? undefined : this.rowEdits, this.guarded ? mcpBatchTimeoutMs : undefined);
				} catch (error) {
					if ((error as {disconnected?: boolean} | null)?.disconnected) this.drop(key, entry);
					throw error;
				}
			});
			if (!pageResult) databaseError(404, "查询结果已过期或无法继续分页，请重新执行");
			entry.pending = Boolean(driverConnection(conn).serverStatus & inTransactionFlag);
			return {...pageResult, pendingTransaction: entry.pending};
		});
	}

	async finish(id: string, key: string, action: "commit" | "rollback"): Promise<void> {
		await this.use(id, key, async (conn, session) => {
			if (!session.pending) databaseError(409, "当前没有待提交的事务");
			await conn[action]();
			this.rowEdits.forget(id, key);
			session.pending = false;
		}, undefined, true);
	}
}

async function queryRowSource(conn: Connection, entry: Session, sql: string): Promise<Omit<MysqlRowSource, "columns"> | undefined> {
	if (!/^\s*SELECT\b/i.test(sql) ||
		executableComment.test(sql) || entry.ansiQuotes || (driverConnection(conn).serverStatus & noBackslashEscapesFlag)) return;
	try {
		const statement = parser.astify(sql, {database: "MySQL"});
		if (Array.isArray(statement) || statement.type !== "select") return;
		const {from, columns, groupby, distinct, with: cte, _next} = statement as typeof statement & {_next?: unknown};
		const relation = Array.isArray(from) && from.length === 1 ? from[0] : undefined;
		if (!relation || !("table" in relation) || !relation.table || groupby || distinct || cte?.length || _next ||
			statement.having || Object.values(statement).some(containsIndirectSource) ||
			!Array.isArray(columns) || columns.some(({expr}) => expr.type !== "column_ref") || !queryNodesAreReadOnly(statement)) return;
		const settings = await transactionSettings(conn);
		entry.sessionReadOnly = settings.readOnly;
		const [context] = await conn.query<RowDataPacket[]>("SELECT DATABASE() AS name, @@lower_case_table_names AS caseMode");
		const database = relation.db ?? context[0]?.name;
		if (typeof database !== "string") return;
		const fold = context[0]?.caseMode === 1 ? (name: string) => name.toLowerCase() : (name: string) => name;
		const target = {connectionId: entry.id, database: fold(database), table: fold(relation.table)};
		const schema = await tableSchema(conn, target);
		if (schema.type !== "table") return;
		// A temporary table can shadow a persistent table with the same name.
		if (!await isPersistentTable(conn, target)) return;
		return {target, schema, session: "query", generation: entry.generation, allowAll: !entry.transactionMayBeOverridden && settings.repeatableRead};
	} catch {
		// Metadata access is optional for executing the user's query.
		return;
	}
}

async function executeSql(connection: Connection, entry: Session, cache: MysqlQueryResults, batch: ReturnType<MysqlQueryResults["start"]>,
	info: Omit<DatabaseResultSet, "part">, sql: string, cellTexts: MysqlCellTexts, rowEdits?: MysqlRowEdits, timeoutMs?: number): Promise<void> {
	const candidate = rowEdits && await queryRowSource(connection, entry, sql);
	const cell = (value: unknown): DatabaseCell => {
		if (value == null) return null;
		if (Buffer.isBuffer(value)) return {kind: "binary", bytes: String(value.length)};
		return cellTexts.preview(String(value), rowEdits ? batch.connectionId : undefined, batch.sessionId);
	};
	return new Promise((resolve, reject) => {
		const raw = driverConnection(connection);
		let current: ReturnType<MysqlQueryResults["addResult"]> | undefined;
		let source: MysqlRowSource | undefined;
		let part = 0;
		let last: DatabaseResultSet | undefined;
		const recordReadOnly = () => {
			if (!rowEdits || !current?.info.columns) return;
			const readOnly = Boolean(info.readOnly || entry.readOnly || isReadOnlyTransaction(raw.serverStatus, entry.sessionReadOnly));
			current.info.readOnly = readOnly;
			if (!readOnly) return;
			delete current.info.editableColumns;
			delete current.info.editColumnTypes;
			for (const id of current.editIds) if (id) rowEdits.consume(id);
			current.editIds.length = 0;
		};
		const query = raw.query({sql, rowsAsArray: true});
		const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
			cache.discardLast(batch, current);
			reject(Object.assign(new Error("SQL 执行超时，会话已断开"), {statusCode: 408, disconnected: true}));
			connection.destroy();
		}, timeoutMs);
		query.on("fields", (fields?: FieldPacket[]) => {
			recordReadOnly();
			current = undefined;
			if (++part > maxResultsPerStatement) {
				if (last) last.truncated = true;
				return;
			}
			last = {...info, part, ...(fields ? {columns: fields.slice(0, maxColumns).map(({name}) => name),
				truncated: fields.length > maxColumns} : {})};
			if (rowEdits && fields) last.columnSources = fields.slice(0, maxColumns).map(({db, orgTable, orgName}) => {
				const database = db || entry.ddlContext?.database;
				if (!database || !orgTable || !orgName) return null;
				const temporary = entry.temporaryTables?.has(temporaryTableKey(database, orgTable, entry.ddlContext?.caseMode ?? 0));
				return {database, table: orgTable, column: orgName,
					...(temporary || entry.temporaryTablesUncertain ? {sourceSession: entry.ddlSessionId} : {}),
					...(temporary ? {temporary: true as const} : {})};
			});
			source = undefined;
			if (candidate && fields && fields.length <= maxColumns) {
				const columns = fields.map(({orgName}) => orgName);
				if (new Set(columns).size === columns.length && fields.every(({db, orgTable, orgName}) =>
					db === candidate.target.database && orgTable === candidate.target.table &&
						candidate.schema.columns.some(({name}) => name === orgName))) {
					const {database, table} = candidate.target;
					const {type, primaryKey, updateDeniedColumns} = candidate.schema;
					last.rowSource = {database, table, schema: {
						type, primaryKey, columns: columns.map(name => candidate.schema.columns.find(c => c.name === name)!),
						updateDeniedColumns: updateDeniedColumns?.filter(name => columns.includes(name)),
					}};
					source = {...candidate, columns};
					last.updateDeniedColumns = columns.flatMap((name, index) => candidate.schema.updateDeniedColumns?.includes(name) ? [index] : []);
					const types = editableColumnTypes(source);
					const editable = Object.keys(types).map(Number);
					if (entry.readOnly || info.readOnly || isReadOnlyTransaction(raw.serverStatus, entry.sessionReadOnly)) source = undefined;
					else if (editable.length) {
						last.editableColumns = editable;
						last.editColumnTypes = types;
					} else if (!primaryKey.length || !primaryKey.every(name => columns.includes(name))) source = undefined;
				}
			}
			current = cache.addResult(batch, last);
		});
		query.on("result", (row: unknown[] | (ResultSetHeader & {stateChanges?: {systemVariables?: Record<string, string>}})) => {
			if (!Array.isArray(row)) {
				const variables = row.stateChanges?.systemVariables;
				if (variables?.sql_mode !== undefined) entry.ansiQuotes = hasAnsiQuotes(variables.sql_mode);
				const readOnly = variables?.transaction_read_only ?? variables?.tx_read_only;
				if (readOnly !== undefined) entry.sessionReadOnly = readOnly === "ON";
				if (current) Object.assign(current.info, {affectedRows: row.affectedRows, message: row.info});
				return;
			}
			if (current?.info.columns && !current.full) {
				const editId = source && rowEdits?.save(source, batch.sessionId, row);
				cache.addRow(batch, current, row.slice(0, maxColumns).map(cell), editId);
			}
		});
		query.once("error", (error) => {
			clearTimeout(timeout);
			cache.discardLast(batch, current);
			reject(error);
		});
		query.once("end", () => {clearTimeout(timeout); recordReadOnly(); resolve();});
	});
}
