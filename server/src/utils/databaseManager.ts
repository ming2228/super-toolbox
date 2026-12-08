import {createHash} from "node:crypto";
import mysql, {type Connection, type Pool, type ResultSetHeader, type RowDataPacket} from "mysql2/promise";
import type {
	DatabaseCellEdit, DatabaseCellEditResult, DatabaseColumn, DatabaseFieldValue, DatabasePage, DatabaseQuery, DatabaseRow,
	DatabaseTable, DatabaseTableSchema, DatabaseTarget
} from "../../../shared/databaseManager.js";
import {getDatabaseCredentials} from "./mysqlConnStore.js";
import {SYSTEM_DATABASES} from "./mysqlMigrateService.js";
import {managerConnectionOptions, openManagerConnection, type MysqlCredentials} from "./mysqlManagerConnection.js";
import {autocommitFlag, driverConnection, inTransactionFlag, MysqlWorkbench, noBackslashEscapesFlag, readOnlyTransactionFlag} from "./mysqlWorkbench.js";
import {editStrategy, isPersistentTable, planCellEdit, previewCellEdit, transactionSettings, type MysqlRowSource} from "./mysqlRowEdits.js";
import {binaryTypes, tableSchema, userDatabase} from "./mysqlTableSchema.js";
import {buildManagerDdl} from "./mysqlManagerDdl.js";
import type {DatabaseDdlChange} from "../../../shared/databaseManager.js";
import {requireVaultUnlocked} from "./vaultService.js";

type Executor = Pick<Connection, "execute" | "query">;
const integerBits = new Map([["tinyint", 8], ["smallint", 16], ["mediumint", 24], ["int", 32], ["bigint", 64]]);
const textTypes = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "json", "enum", "set"]);

function fail(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
}

const identifier = (value: string) => mysql.escapeId(value, true);
const qualified = ({database, table}: DatabaseTarget) => `${identifier(database)}.${identifier(table)}`;

async function getVersion(conn: Executor): Promise<string> {
	const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS version");
	return String(rows[0]?.version ?? "");
}

async function discoverDatabases(conn: Executor) {
	const [rows] = await conn.query<RowDataPacket[]>("SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY SCHEMA_NAME");
	return rows.map(({name}) => String(name)).filter((name) => !SYSTEM_DATABASES.has(name.toLowerCase()));
}

export async function testDatabaseLogin(cfg: MysqlCredentials) {
	requireVaultUnlocked();
	const conn = await openManagerConnection(cfg);
	try {
		return {version: await getVersion(conn), databases: await discoverDatabases(conn)};
	} finally {
		await conn.end();
	}
}

export class DatabaseManager {
	readonly workbench = new MysqlWorkbench();
	private activeCellEdits = new Set<string>();
	private pools = new Map<string, {pool: Pool; fingerprint: string}>();

	private async use<T>(id: string, run: (conn: Connection) => Promise<T>): Promise<T> {
		const login = getDatabaseCredentials(id);
		if (login.transport?.ssh) {
			const conn = await openManagerConnection(login);
			try {return await run(conn);} finally {await conn.end();}
		}
		const fingerprint = createHash("sha256").update(JSON.stringify(login)).digest("hex");
		let entry = this.pools.get(id);
		this.pools.delete(id);
		if (entry && entry.fingerprint !== fingerprint) {
			void entry.pool.end().catch(() => {});
			entry = undefined;
		}
		if (!entry) entry = {
			fingerprint,
			pool: mysql.createPool({...managerConnectionOptions(login), connectionLimit: 4, maxIdle: 1, idleTimeout: 30_000, queueLimit: 12})
		};
		this.pools.set(id, entry);
		if (this.pools.size > 12) {
			const oldest = this.pools.keys().next().value;
			if (oldest !== undefined) this.closePool(oldest);
		}
		const conn = await entry.pool.getConnection();
		try {
			if (login.settings?.readOnly) await conn.query("SET SESSION TRANSACTION READ ONLY");
			return await run(conn);
		} finally {
			conn.release();
		}
	}

	forget(id: string): void {
		this.closePool(id);
		this.workbench.forget(id);
	}

	private closePool(id: string): void {
		const entry = this.pools.get(id);
		this.pools.delete(id);
		if (entry) void entry.pool.end().catch(() => {});
	}

	async close(): Promise<void> {
		this.workbench.close();
		const entries = [...this.pools.values()];
		this.pools.clear();
		await Promise.allSettled(entries.map(({pool}) => pool.end()));
	}

	databases(id: string): Promise<{version: string; databases: string[]}> {
		return this.use(id, async (conn) => ({version: await getVersion(conn), databases: await discoverDatabases(conn)}));
	}

	completion(id: string, database?: string) {
		return this.use(id, async (conn) => {
			const [rows] = await conn.execute<RowDataPacket[]>(
				"SELECT TABLE_SCHEMA AS databaseName, TABLE_NAME AS tableName, COLUMN_NAME AS columnName FROM INFORMATION_SCHEMA.COLUMNS ORDER BY (TABLE_SCHEMA = ?) DESC, TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT 24000", [database ?? ""]);
			return rows.map((row) => [String(row.databaseName), String(row.tableName), String(row.columnName)] as const);
		});
	}

	search(id: string, text: string) {
		return this.use(id, async (conn) => {
			const databases = await discoverDatabases(conn);
			const [rows] = await conn.execute<RowDataPacket[]>(
				"SELECT TABLE_SCHEMA AS databaseName, TABLE_NAME AS tableName, TABLE_TYPE AS kind FROM INFORMATION_SCHEMA.TABLES WHERE LOWER(TABLE_NAME) LIKE ? ESCAPE '=' ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT 2000",
				["%" + text.toLowerCase().replace(/[=%_]/g, "=$&") + "%"]);
			const allowed = new Set(databases);
			const matches = rows.filter(({databaseName}) => allowed.has(String(databaseName))).map(({databaseName, tableName, kind}) => ({
				database: String(databaseName), name: String(tableName), type: kind === "VIEW" ? "view" as const : "table" as const
			}));
			return {databases, matches};
		});
	}

	ddl(target: DatabaseTarget) {
		userDatabase(target.database);
		return this.use(target.connectionId, async (conn) => {
			const [tables] = await conn.execute<RowDataPacket[]>("SELECT TABLE_TYPE AS kind, TABLE_COMMENT AS comment FROM INFORMATION_SCHEMA.TABLES WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ?", [target.database, target.table]);
			if (!tables.length) fail(404, "表或视图不存在");
			const [definition] = await conn.query<RowDataPacket[]>((tables[0]?.kind === "VIEW" ? "SHOW CREATE VIEW " : "SHOW CREATE TABLE ") + qualified(target));
			const [indexes] = await conn.execute<RowDataPacket[]>("SELECT DISTINCT INDEX_NAME AS name FROM INFORMATION_SCHEMA.STATISTICS WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ? ORDER BY name", [target.database, target.table]);
			const row = definition[0];
			return {sql: String(row?.["Create Table"] ?? row?.["Create View"] ?? ""), comment: String(tables[0]?.comment ?? ""), indexes: indexes.map(({name}) => String(name))};
		});
	}

	async collations(id: string, database: string) {
		userDatabase(database);
		return this.use(id, async (conn) => {
			const [schema] = await conn.execute<RowDataPacket[]>("SELECT DEFAULT_COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?", [database]);
			const [rows] = await conn.query<RowDataPacket[]>("SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLLATIONS ORDER BY CHARACTER_SET_NAME, COLLATION_NAME");
			return {current: String(schema[0]?.collation ?? ""), entries: rows.map(({charset, collation}) => ({charset: String(charset), collation: String(collation)}))};
		});
	}

	changeDdl(id: string, database: string, table: string | undefined, change: DatabaseDdlChange, apply: boolean) {
		userDatabase(database);
		if (getDatabaseCredentials(id).settings?.readOnly) fail(403, "连接处于只读模式");
		return this.use(id, async (conn) => {
			const sql = await buildManagerDdl(conn, database, table, change);
			if (apply) await conn.query({sql, timeout: 20_000});
			return {sql};
		});
	}

	tables(id: string, database: string): Promise<DatabaseTable[]> {
		userDatabase(database);
		return this.use(id, async (conn) => {
			const [rows] = await conn.execute<RowDataPacket[]>(`
				SELECT TABLE_NAME AS name, TABLE_TYPE AS kind
				FROM INFORMATION_SCHEMA.TABLES
				WHERE BINARY TABLE_SCHEMA = BINARY ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
				ORDER BY TABLE_TYPE, TABLE_NAME`, [database]);
			return rows.map(({name, kind}) => ({name: String(name), type: kind === "VIEW" ? "view" : "table"}));
		});
	}

	schema(target: DatabaseTarget): Promise<DatabaseTableSchema> {
		return this.use(target.connectionId, async (conn) => {
			const {type, columns, primaryKey} = await tableSchema(conn, target);
			return {type, columns, primaryKey};
		});
	}

	rows(target: DatabaseTarget, query: DatabaseQuery, session?: string, previewSession = session): Promise<DatabasePage> {
		const readOnly = getDatabaseCredentials(target.connectionId).settings?.readOnly;
		const run = async (conn: Connection): Promise<DatabasePage> => {
			const schema = await tableSchema(conn, target);
			const scope = previewSession && (!session || previewSession === session) ? previewSession : undefined;
			const source: MysqlRowSource | undefined = scope && !readOnly && schema.type === "table" && schema.columns.some(({writable}) => writable)
				? {target, schema, columns: schema.columns.map(({name}) => name), session: session ? "table" : "pool", allowAll: true} : undefined;
			if (scope) this.workbench.rowEdits.forget(target.connectionId, scope);
			const rawBinary = new Set(source ? schema.primaryKey.length ? schema.primaryKey : schema.columns.map(({name}) => name) : []);
			const {sql, params} = buildRowsQuery(target, schema, query, Boolean(source), rawBinary);
			const primaryKey = schema.primaryKey.map((name) => schema.columns.findIndex((column) => column.name === name));
			return new Promise((resolve, reject) => {
				const rows: DatabaseRow[] = [];
				let hasNext = false;
				// Keep only previews in the page response while receiving long values one row at a time.
				const cursor = driverConnection(conn).execute({sql, rowsAsArray: true, timeout: 15_000}, params);
				const readRow = (row: unknown[]) => {
					if (rows.length === query.size) {
						hasNext = true;
						return;
					}
					const cells = row.map((value, index) => {
						if (value == null) return null;
						if (binaryTypes.has(schema.columns[index]!.dataType)) {
							return {kind: "binary" as const, bytes: String(Buffer.isBuffer(value) ? value.length : value)};
						}
						return this.workbench.cellTexts.preview(String(value), target.connectionId, previewSession);
					});
					const keyCells = primaryKey.map((index) => cells[index]);
					const key = keyCells.length && keyCells.every((cell) => typeof cell === "string") ? keyCells : undefined;
					rows.push({cells, key, editId: source && scope ? this.workbench.rowEdits.save(source, scope, row.map((value, index) =>
						binaryTypes.has(schema.columns[index]!.dataType) && !Buffer.isBuffer(value) && value !== null ? undefined : value)) : undefined});
				};
				cursor.on("result", readRow);
				cursor.once("error", (error) => {
					cursor.removeListener("result", readRow);
					reject(error);
				});
				cursor.once("end", () => resolve({rows, hasNext}));
			});
		};
		return session ? this.workbench.use(target.connectionId, session, run) : this.use(target.connectionId, run);
	}

	cellText(connectionId: string, textId: string, session?: string): {text: string} {
		const text = this.workbench.cellTexts.read(connectionId, textId, session);
		if (text === undefined) fail(404, "完整内容已过期或不在缓存中，请刷新表数据或重新执行查询");
		return {text};
	}

	async editCell(connectionId: string, input: DatabaseCellEdit, apply: boolean): Promise<{sql: string} | DatabaseCellEditResult> {
		const login = getDatabaseCredentials(connectionId);
		if (login.settings?.readOnly) fail(403, "连接处于只读模式");
		const {source, values} = this.workbench.rowEdits.read(connectionId, input.session, input.editId);
		const run = async (conn: Connection): Promise<{sql: string} | DatabaseCellEditResult> => {
			// Recheck the token inside the connection scope in case another request consumed it.
			this.workbench.rowEdits.read(connectionId, input.session, input.editId);
			const settings = await transactionSettings(conn);
			const raw = driverConnection(conn);
			if (settings.readOnly || (raw.serverStatus & readOnlyTransactionFlag)) fail(403, "当前会话处于只读模式");
			const target = source.target;
			const existing = source.session !== "pool";
			const plan = async () => {
				if (source.session === "query" && !await isPersistentTable(conn, target)) {
					fail(409, "查询来源已变化，请重新执行查询");
				}
				return planCellEdit(source, values, input.column, input.value, await tableSchema(conn, target));
			};
			const lockRow = editStrategy(source, values)?.kind === "all";
			if (lockRow && existing && !settings.repeatableRead) {
				fail(409, "无主键或可用唯一索引时，仅支持可重复读或串行化事务");
			}
			if (!apply) return {sql: previewCellEdit(await plan(), Boolean(raw.serverStatus & noBackslashEscapesFlag))};

			const begin = !existing || !(raw.serverStatus & inTransactionFlag);
			const autoCommit = !existing || Boolean(raw.serverStatus & autocommitFlag);
			if (begin) {
				if (lockRow) await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
				await conn.beginTransaction();
			}
			try {
				// Hold the base table's metadata lock until the guarded update completes.
				await conn.query({sql: `SELECT 1 FROM ${qualified(target)} LIMIT 0`, timeout: 15_000});
				const update = await plan();
				if (update.lockSql) {
					const [matches] = await conn.execute<RowDataPacket[]>({sql: update.lockSql, timeout: 15_000}, update.identityParams);
					if (matches.length !== 1) fail(409, matches.length ? "原始值匹配多条记录，无法确定要更新的行" : "原始记录已变化，请刷新数据");
				}
				const [result] = await conn.execute<ResultSetHeader>({sql: update.sql, timeout: 15_000}, update.params);
				if (result.affectedRows !== 1) fail(409, "原始记录已变化，请刷新数据");
				if (begin && autoCommit) await conn.commit();
				this.workbench.rowEdits.consume(input.editId);
				return {
					cell: this.workbench.cellTexts.preview(input.value, connectionId, input.session),
					pendingTransaction: existing && !(begin && autoCommit) && Boolean(result.serverStatus & inTransactionFlag),
				};
			} catch (error) {
				if (begin) await conn.rollback().catch(() => conn.destroy());
				throw error;
			}
		};
		if (source.session !== "pool") return this.workbench.use(connectionId, input.session, async (conn, entry) => {
			try {
				const result = await run(conn);
				if ("pendingTransaction" in result) entry.pending = result.pendingTransaction;
				return result;
			} catch (error) {
				if (apply && source.session === "table" && !entry.pending) await conn.rollback().catch(() => conn.destroy());
				throw error;
			}
		}, undefined, true);
		if (login.settings?.transaction === "manual") fail(409, "手动事务需要在原会话中修改");
		// Standalone table browsing shares a pool. Serialize a token's apply operation even across pooled connections.
		if (this.activeCellEdits.has(input.editId)) fail(409, "正在提交此修改");
		this.activeCellEdits.add(input.editId);
		try {
			return await this.use(connectionId, run);
		} finally {
			this.activeCellEdits.delete(input.editId);
		}
	}

	mutate(target: DatabaseTarget, action: "insert" | "update" | "delete", values: DatabaseFieldValue[], key?: string[], session?: string): Promise<void> {
		const settings = getDatabaseCredentials(target.connectionId).settings;
		if (settings?.readOnly) fail(403, "连接处于只读模式");
		if (settings?.transaction === "manual" && !session) fail(400, "手动事务需要表标签会话");
		const run = async (conn: Executor) => {
			const schema = await tableSchema(conn, target);
			const mysql5 = action !== "insert" && (await getVersion(conn)).startsWith("5.");
			const {sql, params} = buildRowMutation(target, schema, action, values, key, mysql5);
			const [result] = await conn.execute<ResultSetHeader>({sql, timeout: 15_000}, params);
			if (action !== "insert" && !result.affectedRows) fail(409, "记录已不存在，请刷新数据");
		};
		return session ? this.workbench.use(target.connectionId, session, async (conn, state) => {
			await run(conn);
			state.pending = state.manual;
		}) : this.use(target.connectionId, run);
	}
}

function projection(column: DatabaseColumn, capture: boolean, rawBinary: ReadonlySet<string>): string {
	const name = identifier(column.name);
	if (binaryTypes.has(column.dataType)) return rawBinary.has(column.name) ? `CAST(${name} AS BINARY)` : `OCTET_LENGTH(${name})`;
	if (textTypes.has(column.dataType) || (capture && ["float", "double"].includes(column.dataType))) return `CAST(${name} AS CHAR CHARACTER SET utf8mb4)`;
	return name;
}

export function buildRowsQuery(target: DatabaseTarget, schema: DatabaseTableSchema, query: DatabaseQuery, capture = false, rawBinary: ReadonlySet<string> = new Set()) {
	const {page, size, filterColumn, filter} = query;
	const params: string[] = [];
	let where = "";
	if (filter && filterColumn) {
		const col = schema.columns.find(({name}) => name === filterColumn);
		if (!col || binaryTypes.has(col.dataType)) fail(400, "筛选字段无效");
		where = ` WHERE CAST(${identifier(col.name)} AS CHAR) LIKE ? ESCAPE '='`;
		params.push(`%${filter.replace(/[=%_]/g, "=$&")}%`);
	}
	const order = schema.primaryKey.length ? ` ORDER BY ${schema.primaryKey.map(identifier).join(", ")}` : "";
	// Page bounds are validated by the API. Use integer literals for both MySQL versions.
	const sql = `SELECT ${schema.columns.map((column) => projection(column, capture, rawBinary)).join(", ")} FROM ${qualified(target)}${where}${order} LIMIT ${size + 1} OFFSET ${(page - 1) * size}`;
	return {sql, params};
}

function primaryKeyWhere(schema: DatabaseTableSchema, mysql5: boolean, key?: string[]): string {
	if (!key || !schema.primaryKey.length || key.length !== schema.primaryKey.length) fail(400, "需要完整的主键值");
	return schema.primaryKey.map((name, index) => {
		const col = schema.columns.find((column) => column.name === name);
		if (!col || binaryTypes.has(col.dataType)) fail(400, "此主键类型暂不支持编辑或删除");
		let parameter = "?";
		const bits = integerBits.get(col.dataType);
		const value = key[index]!;
		if (bits !== undefined) {
			const unsigned = col.type.includes("unsigned");
			if (!/^-?\d{1,20}$/.test(value)) fail(400, "主键值无效");
			const limit = 1n << BigInt(unsigned ? bits : bits - 1);
			const number = BigInt(value);
			if (number < (unsigned ? 0n : -limit) || number >= limit) fail(400, "主键值超出类型范围");
			// MySQL 8 can infer a signed parameter for an unsigned cast.
			// MySQL 5.7 needs an integer cast for unsigned BIGINT range comparisons in writes.
			parameter = mysql5 ? `CAST(? AS ${unsigned ? "UNSIGNED" : "SIGNED"})` : "CAST(? AS DECIMAL(20,0))";
		} else if (col.dataType === "decimal") {
			const [, precision, scale] = /^decimal\((\d+),(\d+)\)/i.exec(col.type) ?? ["", "10", "0"];
			const parts = /^-?(\d+)(?:\.(\d+))?$/.exec(value);
			if (!parts || parts[1]!.replace(/^0+/, "").length > Number(precision) - Number(scale) ||
				(parts[2]?.length ?? 0) > Number(scale) || (value.startsWith("-") && col.type.includes("unsigned"))) {
				fail(400, "主键值无效");
			}
			parameter = `CAST(? AS DECIMAL(65,${scale}))`;
		}
		return `${identifier(name)} = ${parameter}`;
	}).join(" AND ");
}

export function buildRowMutation(
	target: DatabaseTarget, schema: DatabaseTableSchema, action: "insert" | "update" | "delete",
	fields: DatabaseFieldValue[], key?: string[], mysql5 = false
): {sql: string; params: (string | null)[]} {
	if (schema.type !== "table") fail(403, "视图仅支持查看");
	const table = qualified(target);
	if (action === "delete") {
		const where = primaryKeyWhere(schema, mysql5, key);
		return {sql: `DELETE FROM ${table} WHERE ${where} LIMIT 1`, params: key!};
	}
	const names = new Set<string>();
	for (const field of fields) {
		const column = schema.columns.find(({name}) => name === field.column);
		if (!column?.writable || (action === "update" && schema.primaryKey.includes(field.column)) || names.has(field.column)) {
			fail(400, "提交包含重复或不可写字段");
		}
		if (!column.nullable && field.value === null) fail(400, `字段 ${field.column} 不允许 NULL`);
		names.add(field.column);
	}
	const params = fields.map(({value}) => value);
	if (action === "insert") {
		const columns = [...names].map(identifier).join(", ");
		return {sql: `INSERT INTO ${table} (${columns}) VALUES (${fields.map(() => "?").join(", ")})`, params};
	}
	if (!fields.length) fail(400, "没有需要保存的字段");
	const where = primaryKeyWhere(schema, mysql5, key);
	const set = [...names].map((name) => `${identifier(name)} = ?`).join(", ");
	return {sql: `UPDATE ${table} SET ${set} WHERE ${where} LIMIT 1`, params: [...params, ...key!]};
}
