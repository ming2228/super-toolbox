import {createHash} from "node:crypto";
import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import {databaseDdlBusyMessage, databaseDdlFailureMessage, type DatabaseColumn, type DatabaseDdlDefinition,
	type DatabaseTarget} from "../../../shared/databaseManager.js";
import {openManagerConnection, type MysqlCredentials} from "./mysqlManagerConnection.js";
import {mysqlColumnDefinition} from "./mysqlTableReference.js";
import {userDatabase} from "./mysqlTableSchema.js";
import {ServerCache} from "./serverCache.js";
import {requireVaultUnlocked} from "./vaultService.js";

export const ddlCacheSeconds = 300;
const idleMs = 60_000;
const queueLimit = 12;
const queueWaitMs = 15_000;
const statementTimeout = 5_000;

type Column = Pick<DatabaseColumn, "name" | "type" | "nullable" | "defaultValue" | "comment" | "extra">;
type DdlMetadata = {definition: DatabaseDdlDefinition; columns: Column[]; comment: string; indexes: string[]};
export type MysqlDdlContext = {caseMode: number; sqlMode: string; database?: string};
export type MysqlDdlMetadata = DdlMetadata;

type DdlSession = {
	fingerprint: string;
	connection?: Promise<Connection>;
	tail: Promise<void>;
	pending: number;
	idle?: ReturnType<typeof setTimeout>;
};

const cachePrefix = (...parts: string[]) => JSON.stringify(["mysql-ddl", ...parts]).slice(0, -1) + ",";
const escapeId = (name: string) => mysql.escapeId(name, true);
const qualified = ({database, table}: DatabaseTarget) => `${escapeId(database)}.${escapeId(table)}`;
const timed = (sql: string) => ({sql, timeout: statementTimeout});
const fingerprint = (login: MysqlCredentials) => createHash("sha256").update(JSON.stringify(login)).digest("hex");
const metadataIdentity = ({host, port, user, transport}: MysqlCredentials) =>
	createHash("sha256").update(JSON.stringify([host, port, user, transport])).digest("hex");

export function ddlError(message = databaseDdlFailureMessage, statusCode = 502): Error {
	return Object.assign(new Error(message), {statusCode});
}

export function ddlLookupMessage(error: unknown): string {
	return error instanceof Error && error.message === databaseDdlBusyMessage ? databaseDdlBusyMessage : databaseDdlFailureMessage;
}

export function ddlObjectName(name: string, caseMode: number): string {
	return caseMode === 0 ? name : name.toLowerCase();
}

export async function readMysqlDdlContext(conn: Connection): Promise<MysqlDdlContext> {
	const [rows] = await conn.query<RowDataPacket[]>(timed("SELECT DATABASE() AS db, @@lower_case_table_names AS caseMode, @@SESSION.sql_mode AS sqlMode"));
	const row = rows[0];
	return {caseMode: Number(row?.caseMode ?? 0), sqlMode: String(row?.sqlMode ?? ""), database: row?.db ?? undefined};
}

export async function readMysqlDdl(conn: Connection, target: DatabaseTarget, caseMode: number, temporaryOnly = false): Promise<DdlMetadata> {
	userDatabase(target.database);
	const [rows] = await conn.query<RowDataPacket[]>(timed("SHOW CREATE TABLE " + qualified(target)));
	const sql = String(rows[0]?.["Create Table"] ?? rows[0]?.["Create View"] ?? "");
	const temporary = /^CREATE\s+TEMPORARY\s+TABLE\b/i.test(sql);
	if (!sql || (temporaryOnly && !temporary)) throw ddlError();
	const [fields] = await conn.query<RowDataPacket[]>(timed("SHOW FULL COLUMNS FROM " + qualified(target)));
	const columns: Column[] = fields.map((field) => ({
		name: String(field.Field), type: String(field.Type), nullable: field.Null === "YES",
		defaultValue: field.Default == null ? null : String(field.Default),
		comment: String(field.Comment ?? ""), extra: String(field.Extra ?? ""),
	}));
	if (temporary) return {definition: {target, kind: "temporary", sql}, columns, comment: "", indexes: []};

	const normalize = (name: string) => ddlObjectName(name, caseMode);
	const database = normalize(target.database);
	const table = normalize(target.table);
	const schemaColumn = caseMode === 0 ? "TABLE_SCHEMA" : "LOWER(TABLE_SCHEMA)";
	const tableColumn = caseMode === 0 ? "TABLE_NAME" : "LOWER(TABLE_NAME)";
	const filter = `BINARY ${schemaColumn} = BINARY ? AND BINARY ${tableColumn} = BINARY ?`;
	const [names] = await conn.query<RowDataPacket[]>(timed(
		`SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_COMMENT AS comment FROM INFORMATION_SCHEMA.TABLES WHERE ${filter}`), [database, table]);
	const canonical = names[0] ? {...target, database: String(names[0].db), table: String(names[0].name)} : target;
	const kind = rows[0]?.["Create View"] === undefined ? "table" : "view";
	const [indexes] = kind === "view" ? [[]] : await conn.query<RowDataPacket[]>(timed(
		`SELECT DISTINCT INDEX_NAME AS name FROM INFORMATION_SCHEMA.STATISTICS WHERE ${filter} ORDER BY name`), [database, table]);
	return {definition: {target: canonical, kind, sql}, columns, comment: String(names[0]?.comment ?? ""),
		indexes: indexes.map(({name}) => String(name))};
}

export function ddlColumn({definition, columns}: DdlMetadata, name: string) {
	const column = columns.find((field) => field.name.toLowerCase() === name.toLowerCase());
	if (!column) return undefined;
	return {kind: "column" as const, target: definition.target, tableKind: definition.kind, column,
		sql: definition.kind === "view" ? undefined : mysqlColumnDefinition(definition.sql, column.name)};
}

function isContext(value: unknown): value is MysqlDdlContext {
	const context = value as Partial<MysqlDdlContext> | null;
	return typeof context?.caseMode === "number" && typeof context.sqlMode === "string";
}

function isMetadata(value: unknown): value is DdlMetadata {
	const metadata = value as Partial<DdlMetadata> | null;
	return typeof metadata?.definition?.sql === "string" && typeof metadata.definition.target?.table === "string" &&
		(metadata.definition.kind === "table" || metadata.definition.kind === "view") &&
		Array.isArray(metadata.columns) && Array.isArray(metadata.indexes) && typeof metadata.comment === "string";
}

export class MysqlDdlReader {
	private sessions = new Map<string, DdlSession>();
	private loading = new Map<string, Promise<unknown>>();
	private closed = false;

	constructor(private readonly cache = new ServerCache(), private readonly connect = openManagerConnection) {}

	context(id: string, login: MysqlCredentials): Promise<MysqlDdlContext> {
		const key = JSON.stringify(["mysql-ddl", id, metadataIdentity(login), "context"]);
		return this.load(key, isContext, false, () => this.use(id, login, readMysqlDdlContext));
	}

	async read(target: DatabaseTarget, login: MysqlCredentials, refresh = false, context?: MysqlDdlContext): Promise<DdlMetadata> {
		userDatabase(target.database);
		const {caseMode} = context ?? await this.context(target.connectionId, login);
		const key = JSON.stringify(["mysql-ddl", target.connectionId, metadataIdentity(login), "definition",
			ddlObjectName(target.database, caseMode), ddlObjectName(target.table, caseMode)]);
		return this.load(key, isMetadata, refresh, () => this.use(target.connectionId, login, async (conn) => {
			const result = await readMysqlDdl(conn, target, caseMode);
			if (result.definition.kind === "temporary") throw ddlError();
			return result;
		}));
	}

	invalidate(id: string): void {
		const prefix = cachePrefix(id);
		for (const key of this.loading.keys()) if (key.startsWith(prefix)) this.loading.delete(key);
		try {this.cache.deletePrefix(prefix);} catch { /* The next load can still read MySQL. */ }
	}

	forget(id: string): void {
		this.invalidate(id);
		const entry = this.sessions.get(id);
		if (entry) this.drop(id, entry);
	}

	close(): void {
		this.closed = true;
		this.loading.clear();
		for (const [id, entry] of this.sessions) this.drop(id, entry);
		this.cache.close();
	}

	private async load<T>(key: string, valid: (value: unknown) => value is T, refresh: boolean, read: () => Promise<T>): Promise<T> {
		requireVaultUnlocked();
		if (this.closed) throw ddlError();
		if (!refresh) {
			try {
				const cached = this.cache.get(key);
				if (valid(cached)) return cached;
			} catch { /* A cache failure must not prevent a live DDL lookup. */ }
		}
		const current = this.loading.get(key) as Promise<T> | undefined;
		if (current) return current;
		const loading = read().then(async (result) => {
			requireVaultUnlocked();
			if (this.loading.get(key) === loading) {
				try {await this.cache.set(key, result, ddlCacheSeconds);} catch { /* Return the live definition. */ }
			}
			return result;
		}).finally(() => {
			if (this.loading.get(key) === loading) this.loading.delete(key);
		});
		this.loading.set(key, loading);
		return loading;
	}

	private async use<T>(id: string, login: MysqlCredentials, run: (conn: Connection) => Promise<T>): Promise<T> {
		if (this.closed) throw ddlError();
		const version = fingerprint(login);
		let entry = this.sessions.get(id);
		if (entry && entry.fingerprint !== version) {
			this.drop(id, entry);
			entry = undefined;
		}
		if (!entry) {
			entry = {fingerprint: version, tail: Promise.resolve(), pending: 0};
			this.sessions.set(id, entry);
		}
		if (entry.pending >= queueLimit) throw ddlError();
		clearTimeout(entry.idle);
		const session = entry;
		const queuedAt = Date.now();
		session.pending++;
		const result = session.tail.then(async () => {
			if (this.sessions.get(id) !== session || Date.now() - queuedAt >= queueWaitMs) throw ddlError();
			requireVaultUnlocked();
			const connection = session.connection ??= this.connect(login).then((conn) => {
				const disconnect = () => {if (session.connection === connection) session.connection = undefined;};
				conn.once("end", disconnect);
				conn.on("error", disconnect);
				return conn;
			}, (error) => {
				if (session.connection === connection) session.connection = undefined;
				throw error;
			});
			try {
				const conn = await connection;
				if (this.sessions.get(id) !== session) throw ddlError();
				requireVaultUnlocked();
				const data = await run(conn);
				if (this.sessions.get(id) !== session) throw ddlError();
				return data;
			} catch (error) {
				if ((error as {code?: string} | null)?.code === "PROTOCOL_SEQUENCE_TIMEOUT") {
					void connection.then((conn) => conn.destroy(), () => {});
					if (session.connection === connection) session.connection = undefined;
				}
				throw error;
			}
		});
		session.tail = result.then(() => {}, () => {});
		try {return await result;} finally {
			if (--session.pending === 0 && this.sessions.get(id) === session) {
				session.idle = setTimeout(() => this.drop(id, session), idleMs).unref();
			}
		}
	}

	private drop(id: string, session: DdlSession): void {
		if (this.sessions.get(id) !== session) return;
		this.sessions.delete(id);
		clearTimeout(session.idle);
		void session.connection?.then((conn) => conn.destroy(), () => {});
	}
}
