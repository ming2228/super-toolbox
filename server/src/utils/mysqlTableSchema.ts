import type {Connection, RowDataPacket} from "mysql2/promise";
import type {DatabaseColumn, DatabaseTableSchema, DatabaseTarget} from "../../../shared/databaseManager.js";
import {SYSTEM_DATABASES} from "./mysqlMigrateService.js";

type Executor = Pick<Connection, "execute" | "query">;
export type MysqlTableSchema = DatabaseTableSchema & {engine: string; uniqueKeys: string[][]};

export const binaryTypes = new Set([
	"binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob", "bit",
	"geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection"
]);

export function isGeneratedColumn(extra: string): boolean {
	return /\b(?:VIRTUAL|STORED) GENERATED\b/i.test(extra);
}

function fail(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
}

export function userDatabase(database: string): void {
	if (SYSTEM_DATABASES.has(database.toLowerCase())) fail(403, "系统数据库不可在此管理");
}

export async function tableSchema(conn: Executor, target: DatabaseTarget): Promise<MysqlTableSchema> {
	userDatabase(target.database);
	const params = [target.database, target.table];
	const [tables] = await conn.execute<RowDataPacket[]>(`
		SELECT TABLE_TYPE AS kind, ENGINE AS engine FROM INFORMATION_SCHEMA.TABLES
		WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ?`, params);
	const kind = tables[0]?.kind;
	if (kind !== "BASE TABLE" && kind !== "VIEW") fail(404, "表或视图不存在");
	const [fields] = await conn.execute<RowDataPacket[]>(`
		SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, DATA_TYPE AS dataType, IS_NULLABLE AS nullable,
		       COLUMN_DEFAULT AS defaultValue, EXTRA AS extra, COLUMN_COMMENT AS comment, PRIVILEGES AS privileges
		FROM INFORMATION_SCHEMA.COLUMNS
		WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ?
		ORDER BY ORDINAL_POSITION`, params);
	const columns: DatabaseColumn[] = fields.map((field) => ({
		name: String(field.name), type: String(field.type), dataType: String(field.dataType),
		nullable: field.nullable === "YES", defaultValue: field.defaultValue == null ? null : String(field.defaultValue),
		extra: String(field.extra), comment: String(field.comment),
		writable: kind === "BASE TABLE" && !isGeneratedColumn(field.extra) && !binaryTypes.has(field.dataType)
	}));
	if (!columns.length) fail(404, "没有可查看的字段");
	const [indexes] = await conn.execute<RowDataPacket[]>(`
		SELECT INDEX_NAME AS indexName, COLUMN_NAME AS name FROM INFORMATION_SCHEMA.STATISTICS
		WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ? AND NON_UNIQUE = 0
		ORDER BY INDEX_NAME, SEQ_IN_INDEX`, params);
	const unique = new Map<string, (string | null)[]>();
	for (const {indexName, name} of indexes) {
		const parts = unique.get(indexName) ?? [];
		parts.push(typeof name === "string" ? name : null);
		unique.set(indexName, parts);
	}
	return {
		type: kind === "VIEW" ? "view" : "table", columns,
		primaryKey: (unique.get("PRIMARY") ?? []).filter((name): name is string => name !== null),
		uniqueKeys: [...unique].filter(([name]) => name !== "PRIMARY").map(([, parts]) => parts)
			.filter((parts): parts is string[] => parts.every((name) => name !== null)),
		engine: String(tables[0]?.engine ?? ""),
		updateDeniedColumns: fields.filter(({privileges}) => !String(privileges ?? "").toLowerCase().split(",").includes("update"))
			.map(({name}) => String(name)),
	};
}
