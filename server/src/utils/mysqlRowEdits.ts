import {randomBytes} from "node:crypto";
import {serialize, deserialize} from "node:v8";
import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import type {DatabaseColumn, DatabaseTarget} from "../../../shared/databaseManager.js";
import {binaryTypes, type MysqlTableSchema} from "./mysqlTableSchema.js";

type Original = string | number | Buffer | null;
type Strategy = {kind: "primary" | "unique" | "all"; names: string[]};
export type MysqlRowSource = {
	target: DatabaseTarget; schema: MysqlTableSchema; columns: string[]; session: "pool" | "table" | "query"; allowAll: boolean;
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
	if (source.allowAll && schema.engine.toLowerCase() === "innodb" && schema.columns.every(({name}) => hasValue(name, true))) {
		return {kind: "all", names: schema.columns.map(({name}) => name)};
	}
}

export const editableColumns = ({schema, columns}: MysqlRowSource) =>
	columns.flatMap((name, index) => schema.columns.some((column) => column.name === name && column.writable) ? [index] : []);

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

export function planCellEdit(source: MysqlRowSource, values: Original[], index: number, value: string, current: MysqlTableSchema) {
	const {columns, target, schema} = source;
	const strategy = editStrategy(source, values);
	const checked = editStrategy({...source, schema: current}, values);
	if (!strategy || !checked || JSON.stringify(strategy) !== JSON.stringify(checked) ||
		JSON.stringify(current.columns) !== JSON.stringify(schema.columns) || current.type !== "table") {
		return fail(409, "无法可靠定位原记录，请刷新表数据或重新执行查询");
	}
	const column = current.columns.find(({name}) => name === columns[index]);
	const original = values[index];
	if (!column?.writable || original === undefined || Buffer.isBuffer(original) || (original !== null && String(original) === value)) {
		return fail(400, "没有可提交的字段修改");
	}
	const table = `${id(target.database)}.${id(target.table)}`;
	const match = (name: string, exact: boolean, params: Original[]) =>
		compare(current.columns.find((field) => field.name === name)!, values[columns.indexOf(name)]!, exact, params);
	const identityParams: Original[] = [];
	const identity = strategy.names.map((name) => match(name, strategy.kind === "all", identityParams)).join(" AND ");
	const updateParams = [...identityParams];
	// For key-based edits, refuse to overwrite a concurrent change to the edited field.
	const where = strategy.kind === "all" ? identity : `${identity} AND ${match(column.name, true, updateParams)}`;
	return {
		sql: `UPDATE ${table} SET ${id(column.name)} = ? WHERE ${where} LIMIT 1`,
		params: [value, ...updateParams],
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
		if (Buffer.isBuffer(value) || !noBackslashEscapes) return mysql.escape(value);
		const text = String(value);
		if (text.includes("\0")) return `CONVERT(X'${Buffer.from(text).toString("hex")}' USING utf8mb4)`;
		return "'" + text.replaceAll("'", "''") + "'";
	});
}

export async function isPersistentTable(conn: Connection, target: DatabaseTarget): Promise<boolean> {
	const [rows] = await conn.query<RowDataPacket[]>({sql: `SHOW CREATE TABLE ${id(target.database)}.${id(target.table)}`, timeout: 15_000});
	return /^CREATE TABLE\b/i.test(String(rows[0]?.["Create Table"] ?? ""));
}
