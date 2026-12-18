import {randomBytes} from "node:crypto";
import {serialize, deserialize} from "node:v8";
import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import {normalizeDatabaseCellValue} from "../../../shared/databaseCellValues.js";
import {databaseUpdateDeniedMessage, type DatabaseCellChange, type DatabaseColumn, type DatabaseEditColumn, type DatabaseTarget} from "../../../shared/databaseManager.js";
import {isGeneratedColumn, type MysqlTableSchema} from "./mysqlTableSchema.js";

type Original = string | number | Buffer | null;
type Strategy = {kind: "primary" | "unique" | "all"; names: string[]};
export type MysqlRowSource = {
	target: DatabaseTarget; schema: MysqlTableSchema; columns: string[]; session: "pool" | "table" | "query"; allowAll: boolean; generation?: symbol;
};

const ttl = 300_000;
const budget = 48 * 1024 * 1024;
const maxEntries = 30_000;
const id = (name: string) => mysql.escapeId(name, true);
const fail = (statusCode: number, message: string): never => {
	throw Object.assign(new Error(message), {statusCode});
};

export function editStrategy(source: MysqlRowSource, values: readonly unknown[]): Strategy | undefined {
	const {schema, columns} = source;
	const hasValue = (name: string, nullable = false) => {
		const value = values[columns.indexOf(name)];
		return (nullable && value === null) || typeof value === "string" || Buffer.isBuffer(value) ||
			(typeof value === "number" && Number.isFinite(value));
	};
	if (schema.primaryKey.length) {
		if (schema.primaryKey.every((name) => hasValue(name))) return {kind: "primary", names: schema.primaryKey};
		return;
	}
	const key = schema.uniqueKeys.find((names) => names.every((name) => hasValue(name)));
	if (key) return {kind: "unique", names: key};
	if (!source.allowAll || schema.engine.toLowerCase() !== "innodb") return;
	const baseColumns = schema.columns.filter(({extra}) => !isGeneratedColumn(extra)).map(({name}) => name);
	if (baseColumns.length && baseColumns.every((name) => hasValue(name, true))) {
		return {kind: "all", names: baseColumns};
	}
}

export function editableColumnTypes({schema, columns}: MysqlRowSource): Record<number, DatabaseEditColumn> {
	const types: Record<number, DatabaseEditColumn> = {};
	columns.forEach((name, index) => {
		const column = schema.columns.find((item) => item.name === name);
		if (column?.writable && !schema.updateDeniedColumns?.includes(name)) {
			const {type, dataType, nullable} = column;
			types[index] = {type, dataType, nullable};
		}
	});
	return types;
}

type Entry = {source: MysqlRowSource; session: string; values: Buffer; expires: number};

export class MysqlRowEdits {
	private entries = new Map<string, Entry>();
	private bytes = 0;

	get hasEntries() {return this.entries.size > 0;}

	save(source: MysqlRowSource, session: string, values: unknown[]): string | undefined {
		if (!editStrategy(source, values)) return;
		const snapshot = serialize(values);
		if (snapshot.length > budget) return;
		for (const [key, entry] of this.entries) {
			if (this.entries.size < maxEntries && this.bytes + snapshot.length <= budget) break;
			this.remove(key, entry);
		}
		const key = randomBytes(16).toString("hex");
		this.entries.set(key, {source, session, values: snapshot, expires: Date.now() + ttl});
		this.bytes += snapshot.length;
		return key;
	}

	read(connectionId: string, session: string, key: string) {
		const entry = this.entries.get(key);
		if (!entry || entry.source.target.connectionId !== connectionId || entry.session !== session || entry.expires <= Date.now()) {
			return fail(409, "原始记录已过期，请刷新表数据或重新执行查询");
		}
		return {source: entry.source, values: deserialize(entry.values) as Original[]};
	}

	consume(key: string) {
		const entry = this.entries.get(key);
		if (entry) this.remove(key, entry);
	}

	forget(connectionId: string, session?: string) {
		for (const [key, entry] of this.entries) {
			if (entry.source.target.connectionId === connectionId && (session === undefined || session === entry.session)) this.remove(key, entry);
		}
	}

	sweep(locked: boolean) {
		const now = Date.now();
		for (const [key, entry] of this.entries) if (locked || entry.expires <= now) this.remove(key, entry);
	}

	private remove(key: string, entry: Entry) {
		this.entries.delete(key);
		this.bytes -= entry.values.length;
	}
}

function compare(column: DatabaseColumn, value: Original, exact: boolean, params: Original[]): string {
	const name = id(column.name);
	if (value === null) return `${name} IS NULL`;
	if (column.dataType === "float" || column.dataType === "double") {
		const number = Number(value);
		params.push(column.dataType === "float" ? Math.fround(number) : number);
		return `${name} + 0e0 = ?`;
	}
	params.push(value);
	if (Buffer.isBuffer(value)) return `CAST(${name} AS BINARY) = ?`;
	if (exact) return `CAST(CAST(${name} AS CHAR CHARACTER SET utf8mb4) AS BINARY) = CAST(? AS BINARY)`;
	if (["tinyint", "smallint", "mediumint", "int", "bigint", "year"].includes(column.dataType)) {
		return `${name} = CAST(? AS DECIMAL(20,0))`;
	}
	if (column.dataType === "decimal") {
		const scale = /^decimal\(\d+,(\d+)\)/i.exec(column.type)?.[1] ?? "0";
		return `${name} = CAST(? AS DECIMAL(65,${scale}))`;
	}
	return `${name} = ?`;
}

export function planQueryDelete(source: MysqlRowSource, values: Original[], current: MysqlTableSchema) {
	const {target, schema, columns} = source;
	if (source.session !== "query" || current.type !== "table" || schema.type !== "table" ||
		editStrategy(source, values)?.kind !== "primary" ||
		JSON.stringify(schema.primaryKey) !== JSON.stringify(current.primaryKey) ||
		JSON.stringify(schema.columns) !== JSON.stringify(current.columns)) {
		return fail(409, "查询结果缺少完整主键或表结构已变化，请重新执行查询");
	}
	// Match the original key in index order and reject concurrent changes to the projected values.
	const params: Original[] = [];
	const match = (name: string, exact: boolean) => {
		const column = current.columns.find(field => field.name === name);
		const value = values[columns.indexOf(name)];
		if (!column || !(value === null || typeof value === "string" || Buffer.isBuffer(value) ||
			(typeof value === "number" && Number.isFinite(value)))) return fail(409, "无法核对查询原始值，请重新执行查询");
		return compare(column, value, exact, params);
	};
	// Keep indexable predicates on the key in addition to exact comparisons (including case).
	const predicates = [...current.primaryKey.map(name => match(name, false)), ...columns.map(name => match(name, true))];
	return {sql: `DELETE FROM ${id(target.database)}.${id(target.table)} WHERE ${predicates.join(" AND ")} LIMIT 1`, params};
}

export function planCellEdit(source: MysqlRowSource, values: Original[], column: number, value: string, current: MysqlTableSchema) {
	return planRowEdit(source, values, [{column, value}], current, false);
}

export function planRowEdit(source: MysqlRowSource, values: Original[], changes: DatabaseCellChange[], current: MysqlTableSchema, validate = true) {
	const {columns, target, schema} = source;
	const strategy = editStrategy(source, values);
	const checked = editStrategy({...source, schema: current}, values);
	if (!strategy || !checked || JSON.stringify(strategy) !== JSON.stringify(checked) ||
		JSON.stringify(current.columns) !== JSON.stringify(schema.columns) || current.type !== "table") {
		return fail(409, "无法可靠定位原记录，请刷新表数据或重新执行查询");
	}
	const seen = new Set<number>();
	const assignments = changes.flatMap(({column: index, value}) => {
		const column = current.columns.find(({name}) => name === columns[index]);
		const original = values[index];
		if (column && (schema.updateDeniedColumns?.includes(column.name) || current.updateDeniedColumns?.includes(column.name))) {
			return fail(403, databaseUpdateDeniedMessage);
		}
		if (seen.has(index) || !column?.writable || original === undefined || Buffer.isBuffer(original)) {
			return fail(400, "没有可提交的字段修改");
		}
		seen.add(index);
		const normalized = validate ? normalizeDatabaseCellValue(column, value) : value;
		if (normalized === undefined) return fail(400, `字段 ${column.name} 的值不合法`);
		return normalized === (original === null ? null : String(original)) ? [] : [{index, name: column.name, value: normalized}];
	});
	if (!assignments.length) return fail(400, "没有可提交的字段修改");
	const table = `${id(target.database)}.${id(target.table)}`;
	const match = (name: string, exact: boolean, params: Original[]) =>
		compare(current.columns.find((field) => field.name === name)!, values[columns.indexOf(name)]!, exact, params);
	const identityParams: Original[] = [];
	const identity = strategy.names.map((name) => match(name, strategy.kind === "all", identityParams)).join(" AND ");
	const updateParams = [...identityParams];
	// For key-based edits, refuse to overwrite a concurrent change to the edited field.
	const conditions = strategy.kind === "all" ? [identity] : [identity, ...assignments.map(({name}) => match(name, true, updateParams))];
	return {
		sql: `UPDATE ${table} SET ${assignments.map(({name}) => id(name) + " = ?").join(", ")} WHERE ${conditions.join(" AND ")} LIMIT 1`,
		params: [...assignments.map(({value}) => value), ...updateParams],
		changes: assignments.map(({index, value}) => ({column: index, value})),
		lockSql: strategy.kind === "all" ? `SELECT 1 FROM ${table} WHERE ${identity} LIMIT 2 FOR UPDATE` : undefined,
		identityParams,
	};
}

export async function transactionSettings(conn: Connection) {
	const [rows] = await conn.query<RowDataPacket[]>(
		"SHOW SESSION VARIABLES WHERE Variable_name IN ('transaction_read_only', 'tx_read_only', 'transaction_isolation', 'tx_isolation')");
	return {
		readOnly: rows.some(({Variable_name, Value}) => /read_only$/.test(Variable_name) && Value === "ON"),
		repeatableRead: rows.some(({Variable_name, Value}) => /isolation$/.test(Variable_name) && ["REPEATABLE-READ", "SERIALIZABLE"].includes(Value)),
	};
}

export function previewCellEdit(plan: ReturnType<typeof planCellEdit>, noBackslashEscapes = false) {
	let index = 0;
	// Question marks inside escaped identifiers are part of the identifier.
	return plan.sql.replace(/`(?:``|[^`])*`|\?/g, (token) => {
		if (token !== "?") return token;
		const value = plan.params[index++];
		if (value === null || Buffer.isBuffer(value) || !noBackslashEscapes) return mysql.escape(value);
		const text = String(value);
		if (text.includes("\0")) return `CONVERT(X'${Buffer.from(text).toString("hex")}' USING utf8mb4)`;
		return "'" + text.replaceAll("'", "''") + "'";
	});
}

export async function isPersistentTable(conn: Connection, target: DatabaseTarget): Promise<boolean> {
	const [rows] = await conn.query<RowDataPacket[]>({sql: `SHOW CREATE TABLE ${id(target.database)}.${id(target.table)}`, timeout: 15_000});
	return /^CREATE TABLE\b/i.test(String(rows[0]?.["Create Table"] ?? ""));
}
