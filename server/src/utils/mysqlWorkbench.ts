import {createHash} from "node:crypto";
import type {Connection as RawConnection, FieldPacket, ResultSetHeader, RowDataPacket} from "mysql2";
import mysql, {type Connection} from "mysql2/promise";
import nodeSqlParser from "node-sql-parser";
import type {DatabaseAutomaticQueryPage, DatabaseCell, DatabaseQueryResult, DatabaseResultSet} from "../../../shared/databaseManager.js";
import {getDatabaseCredentials} from "./mysqlConnStore.js";
import {openManagerConnection, type MysqlCredentials} from "./mysqlManagerConnection.js";
import {requireVaultUnlocked} from "./vaultService.js";
import {isUserKeyEnabled} from "./vaultDb.js";
import {hasVaultSession} from "./vaultSession.js";
import {automaticQueryLimit, MysqlQueryBatch} from "./mysqlQueryBatch.js";
import {MysqlQueryResults} from "./mysqlQueryResults.js";
import {MysqlCellTexts} from "./mysqlCellTexts.js";
import {editableColumnTypes, isPersistentTable, MysqlRowEdits, transactionSettings, type MysqlRowSource} from "./mysqlRowEdits.js";
import {tableSchema} from "./mysqlTableSchema.js";

export function databaseError(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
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

function isReadOnlySql(sql: string): boolean {
	if (executableComment.test(sql)) return false;
	try {
		const ast = parser.astify(sql, {database: "MySQL"});
		const statement = Array.isArray(ast) ? ast.length === 1 ? ast[0] : undefined : ast;
		if (statement && ["select", "show", "desc", "describe", "explain"].includes(statement.type) &&
			queryNodesAreReadOnly(statement)) {
			const explain = statement as unknown as {type: string; expr?: {type: string}; analyze?: unknown};
			return explain.type !== "explain" || (!explain.analyze && explain.expr?.type === "select");
		}
	} catch {
		// Fail closed for grammar the parser cannot verify.
	}
	return false;
}

export function assertReadOnlySql(sql: string): void {
	if (executableComment.test(sql)) databaseError(403, "只读连接不允许使用可执行 SQL 注释");
	if (!isReadOnlySql(sql)) databaseError(403, "只读连接仅允许可验证的查询和元数据查看");
}

type Session = {
	id: string;
	fingerprint: string;
	conn: Promise<Connection>;
	defaultDatabase?: string;
	readOnly: boolean;
	sessionReadOnly?: boolean;
	manual: boolean;
	busy: boolean;
	pending: boolean;
	queryConfigured?: boolean;
	ansiQuotes?: boolean;
	transactionMayBeOverridden?: boolean;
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
const batchTimeoutMs = 25_000;
const statementLimit = 100;
const maxColumns = 256;
const maxResultsPerStatement = 16;
const mcpQueryLimit = 1000;
const mcpPreviewSize = 25;
const hasAnsiQuotes = (mode: string) => mode.split(",").includes("ANSI_QUOTES");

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
	constructor(private readonly guarded = false) {}

	private sessions = new Map<string, Session>();
	private results = new MysqlQueryResults();
	readonly cellTexts = new MysqlCellTexts();
	readonly rowEdits = new MysqlRowEdits();
	private sweep = setInterval(() => {
		if (!this.sessions.size && !this.results.hasBatches && !this.cellTexts.hasEntries && !this.rowEdits.hasEntries) return;
		const locked = isUserKeyEnabled() && !hasVaultSession();
		this.results.sweep(locked);
		this.cellTexts.sweep(locked);
		this.rowEdits.sweep(locked);
		for (const [key, entry] of this.sessions) {
			if (locked || (!entry.busy && Date.now() - entry.touched > 300_000)) this.drop(key, entry);
		}
	}, 5_000).unref();

	private drop(key: string, entry: Session): void {
		if (this.sessions.get(key) === entry) this.sessions.delete(key);
		this.rowEdits.forget(entry.id, key);
		void entry.conn.then((conn) => conn.destroy(), () => {});
	}

	private assertCurrentSession(key: string, entry: Session): void {
		if (this.sessions.get(key) !== entry) databaseError(409, "查询会话已关闭");
	}

	forget(id: string): void {
		this.results.forget(id);
		this.cellTexts.forget(id);
		this.rowEdits.forget(id);
		for (const [key, entry] of this.sessions) if (entry.id === id) this.drop(key, entry);
	}

	close(): void {
		clearInterval(this.sweep);
		this.results.clear();
		this.cellTexts.sweep(true);
		this.rowEdits.sweep(true);
		for (const [key, entry] of this.sessions) this.drop(key, entry);
	}

	release(id: string, key: string): void {
		this.results.release(id, key);
		this.cellTexts.forget(id, key);
		this.rowEdits.forget(id, key);
		const entry = this.sessions.get(key);
		if (entry?.id === id) this.drop(key, entry);
	}

	async use<T>(id: string, key: string, run: (conn: Connection, entry: Session, describeError: (error: unknown) => string) => Promise<T>,
		database?: string, existingOnly = false): Promise<T> {
		const cfg = getDatabaseCredentials(id);
		const describeError = this.guarded ? (error: unknown) => mcpMysqlErrorMessage(error, cfg) : errorMessage;
		const fingerprint = createHash("sha256").update(JSON.stringify(cfg)).digest("hex");
		let entry = this.sessions.get(key);
		if (entry?.id && entry.id !== id) databaseError(404, "查询会话不存在");
		if (entry && fingerprint !== entry.fingerprint) {
			this.drop(key, entry);
			entry = undefined;
		}
		if (entry?.busy) databaseError(409, "此标签有正在执行的操作");
		if (!entry) {
			if (existingOnly) databaseError(409, "会话已断开，未提交的事务已回滚");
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
			entry = {id, fingerprint, conn, readOnly, manual, busy: false, pending: false, touched: Date.now(), defaultDatabase: database};
			this.sessions.set(key, entry);
			const created = entry;
			void conn.then((connection) => {
				connection.once("end", () => this.drop(key, created));
				connection.on("error", () => this.drop(key, created));
			}, () => this.drop(key, created));
		}
		entry.busy = true;
		try {
			const conn = await entry.conn;
			this.assertCurrentSession(key, entry);
			requireVaultUnlocked();
			if (database && entry.defaultDatabase !== database) {
				await conn.query("USE " + mysql.escapeId(database, true));
				entry.defaultDatabase = database;
				this.assertCurrentSession(key, entry);
			}
			return await run(conn, entry, describeError);
		} catch (error) {
			if (this.guarded) throw new Error(describeError(error));
			throw error;
		} finally {
			entry.busy = false;
			entry.touched = Date.now();
		}
	}

	query(id: string, key: string, text: string, database?: string, guard?: MysqlQueryGuard): Promise<DatabaseQueryResult> {
		return this.use(id, key, async (conn, entry, describeError) => {
			if (!entry.queryConfigured) {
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
				entry.queryConfigured = true;
			}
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
			for (let statement = 1; ; statement++) {
				let summary = "SQL 解析";
				const firstResult = batch.results.length;
				try {
					const checked = planned?.[statement - 1];
					const noBackslashEscapes = Boolean(raw.serverStatus & noBackslashEscapesFlag);
					const scanned = planned ? undefined : reader.next(noBackslashEscapes, entry.ansiQuotes);
					const next = planned ? checked : scanned;
					if (!next) break;
					summary = next.summary;
					if (statement > statementLimit) databaseError(400, `单次最多执行 ${statementLimit} 条语句`);
					const repeatable = scanned && isReadOnlySql(scanned.sql);
					if (entry.readOnly && !planned && !repeatable) assertReadOnlySql(next.sql);
					if (scanned && !repeatable) {
						this.results.clearAutomaticQueries(batch);
						this.results.clearEdits(batch);
						this.rowEdits.forget(id, key);
						// Session settings and stored routines can change the isolation of the next transaction.
						if (!/^\s*(?:START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(next.sql)) {
							entry.transactionMayBeOverridden = true;
						}
					}
					if (guard) {
						await checked?.check?.();
						guard.verify();
					}
				this.assertCurrentSession(key, entry);
					const remaining = batchTimeoutMs - (Date.now() - start);
					if (remaining <= 0) databaseError(408, "达到批次执行时限，当前语句尚未执行");
					requireVaultUnlocked();
					await executeSql(conn, entry, this.results, batch, {
						statement, summary, autoLimit: next.autoLimit
					}, next.sql, remaining, this.cellTexts, this.guarded ? undefined : this.rowEdits);
					if (repeatable && scanned?.sqlAtOffset && !noBackslashEscapes && !entry.ansiQuotes) {
						this.results.setAutomaticQuery(batch, firstResult, scanned.sqlAtOffset);
					}
					if (checked?.completed) await checked.completed();
				} catch (error) {
					const failure = error as {statusCode?: number; disconnected?: boolean} | null;
					if (failure?.disconnected) this.drop(key, entry);
					if (statement === 1 && failure?.statusCode === 403) {
						this.results.release(id, key);
						throw error;
					}
					this.results.addResult(batch, {statement, part: batch.results.length - firstResult + 1,
						summary, error: describeError(error)});
					break;
				}
			}
			// The script may have used USE. The next run starts with the console's chosen schema.
			if (!entry.readOnly) entry.defaultDatabase = undefined;
			const results = this.results.complete(batch, this.guarded ? mcpPreviewSize : undefined);
			const readOnly = !this.guarded && (entry.readOnly || isReadOnlyTransaction(raw.serverStatus, entry.sessionReadOnly));
			entry.pending = (entry.manual || this.guarded) && this.sessions.get(key) === entry && Boolean(raw.serverStatus & inTransactionFlag);
			return {batchId: batch.id, results, elapsedMs: Date.now() - start, pendingTransaction: entry.pending,
				...(readOnly ? {readOnly} : {})};
		}, database, guard?.existingSession);
	}

	page(id: string, key: string, batchId: string, index: number, page: number, size: number, includeColumns = false) {
		const result = this.results.page(id, key, batchId, index, page, size, includeColumns);
		if (!result) databaseError(404, "查询结果已过期或已清除，请重新执行");
		return result;
	}

	automaticPage(id: string, key: string, batchId: string, index: number, page: number): Promise<DatabaseAutomaticQueryPage> {
		return this.use(id, key, async (conn, entry) => {
			const pageResult = await this.results.automaticPage(id, key, batchId, index, page, async (batch, sql, {statement, summary, readOnly, updateDeniedColumns}) => {
				try {
					await executeSql(conn, entry, this.results, batch, {statement, summary, readOnly, updateDeniedColumns},
						sql, batchTimeoutMs, this.cellTexts, this.guarded ? undefined : this.rowEdits);
				} catch (error) {
					if ((error as {disconnected?: boolean} | null)?.disconnected) this.drop(key, entry);
					throw error;
				}
			});
			if (!pageResult) databaseError(404, "查询结果已过期或无法继续分页，请重新执行");
			entry.pending = entry.manual && Boolean(driverConnection(conn).serverStatus & inTransactionFlag);
			return {...pageResult, pendingTransaction: entry.pending};
		}, undefined, true);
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
	if (entry.readOnly || (driverConnection(conn).serverStatus & readOnlyTransactionFlag) || !/^\s*SELECT\b/i.test(sql) ||
		executableComment.test(sql) || entry.ansiQuotes || (driverConnection(conn).serverStatus & noBackslashEscapesFlag)) return;
	try {
		const statement = parser.astify(sql, {database: "MySQL"});
		if (Array.isArray(statement) || statement.type !== "select") return;
		const {from, columns, groupby, distinct, with: cte, _next} = statement as typeof statement & {_next?: unknown};
		const relation = Array.isArray(from) && from.length === 1 ? from[0] : undefined;
		if (!relation || !("table" in relation) || !relation.table || groupby || distinct || cte?.length || _next ||
			!Array.isArray(columns) || columns.some(({expr}) => expr.type !== "column_ref") || !queryNodesAreReadOnly(statement)) return;
		const settings = await transactionSettings(conn);
		entry.sessionReadOnly = settings.readOnly;
		if (isReadOnlyTransaction(driverConnection(conn).serverStatus, settings.readOnly)) return;
		const [context] = await conn.query<RowDataPacket[]>("SELECT DATABASE() AS name, @@lower_case_table_names AS caseMode");
		const database = relation.db ?? context[0]?.name;
		if (typeof database !== "string") return;
		const fold = context[0]?.caseMode === 1 ? (name: string) => name.toLowerCase() : (name: string) => name;
		const target = {connectionId: entry.id, database: fold(database), table: fold(relation.table)};
		const schema = await tableSchema(conn, target);
		if (schema.type !== "table") return;
		// A temporary table can shadow a persistent table with the same name.
		if (!await isPersistentTable(conn, target)) return;
		return {target, schema, session: "query", allowAll: !entry.transactionMayBeOverridden && settings.repeatableRead};
	} catch {
		// Metadata access is optional for executing the user's query.
		return;
	}
}

async function executeSql(connection: Connection, entry: Session, cache: MysqlQueryResults, batch: ReturnType<MysqlQueryResults["start"]>,
	info: Omit<DatabaseResultSet, "part">, sql: string, remaining: number, cellTexts: MysqlCellTexts, rowEdits?: MysqlRowEdits): Promise<void> {
	const candidate = rowEdits && !info.readOnly && await queryRowSource(connection, entry, sql);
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
		const timeout = setTimeout(() => {
			cache.discardLast(batch, current);
			reject(Object.assign(new Error("SQL 执行超时，会话已断开"), {statusCode: 408, disconnected: true}));
			connection.destroy();
		}, remaining);
		query.on("fields", (fields?: FieldPacket[]) => {
			recordReadOnly();
			current = undefined;
			if (++part > maxResultsPerStatement) {
				if (last) last.truncated = true;
				return;
			}
			last = {...info, part, ...(fields ? {columns: fields.slice(0, maxColumns).map(({name}) => name),
				truncated: fields.length > maxColumns} : {})};
			source = undefined;
			if (candidate && fields && fields.length <= maxColumns) {
				const columns = fields.map(({orgName}) => orgName);
				if (new Set(columns).size === columns.length && fields.every(({db, orgTable, orgName}) =>
					db === candidate.target.database && orgTable === candidate.target.table &&
						candidate.schema.columns.some(({name}) => name === orgName))) {
					source = {...candidate, columns};
					last.updateDeniedColumns = columns.flatMap((name, index) => candidate.schema.updateDeniedColumns?.includes(name) ? [index] : []);
					const types = editableColumnTypes(source);
					const editable = Object.keys(types).map(Number);
					if (editable.length) {
						last.editableColumns = editable;
						last.editColumnTypes = types;
					} else source = undefined;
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
