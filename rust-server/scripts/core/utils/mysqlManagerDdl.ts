import mysql, {type RowDataPacket} from "../../storage/databases.js";
import type {DatabaseDdlChange} from "../../../../shared/databaseManager.js";
import type {Connection} from "../../storage/databases.js";
import {databaseError} from "./mysqlWorkbench.js";

type Executor = Pick<Connection, "execute" | "query">;
const ident = (text: string) => mysql.escapeId(text);
const columnType = /^(?:(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|DECIMAL|FLOAT|DOUBLE)(?:\(\d{1,5}(?:,\s*\d{1,2})?\))?(?: UNSIGNED)?|(?:CHAR|VARCHAR|BINARY|VARBINARY|BIT)\(\d{1,5}\)|(?:DATE|DATETIME|TIMESTAMP|TIME|YEAR|TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT|TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB|JSON|BOOLEAN)(?:\([0-6]\))?)$/i;

export async function buildManagerDdl(conn: Executor, database: string, table: string | undefined, change: DatabaseDdlChange) {
	const [mode] = await conn.query<RowDataPacket[]>("SELECT @@SESSION.sql_mode AS sqlMode");
	const noBackslash = String(mode[0]?.sqlMode).split(",").includes("NO_BACKSLASH_ESCAPES");
	const literal = (value: string) => noBackslash ? "'" + value.replace(/'/g, "''") + "'" : mysql.escape(value);
	if (change.kind === "database") {
		const [rows] = await conn.execute<RowDataPacket[]>(
			"SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLLATIONS WHERE COLLATION_NAME = ?", [change.collation]);
		const values = rows[0];
		if (!values) databaseError(400, "排序规则无效");
		return "ALTER DATABASE " + ident(database) + " CHARACTER SET " + ident(String(values.charset)) + " COLLATE " + ident(String(values.collation));
	}
	if (!table) databaseError(400, "请选择要修改的表");
	const prefix = "ALTER TABLE " + ident(database) + "." + ident(table) + " ";
	switch (change.kind) {
		case "comment":
			return prefix + "COMMENT = " + literal(change.comment);
		case "addColumn":
		case "changeColumn": {
			const type = change.dataType.trim();
			if (!columnType.test(type)) databaseError(400, "暂不支持此字段类型定义");
			const operation = change.kind === "addColumn" ? "ADD COLUMN " : "CHANGE COLUMN " + ident(change.from ?? change.name) + " ";
			const definition = [ident(change.name), type];
			let currentDefault: string | undefined;
			if (change.kind === "changeColumn") {
				const [rows] = await conn.execute<RowDataPacket[]>(`SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation,
					COLUMN_DEFAULT AS defaultValue, EXTRA AS extra FROM INFORMATION_SCHEMA.COLUMNS
					WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ? AND BINARY COLUMN_NAME = BINARY ?`,
					[database, table, change.from ?? change.name]);
				const previous = rows[0];
				if (!previous) databaseError(404, "字段已不存在");
				if (/(?:VIRTUAL|STORED) GENERATED|on update|invisible|storage/i.test(String(previous.extra))) {
					databaseError(400, "此字段有额外属性，请通过 SQL 控制台修改完整定义");
				}
				if (previous.charset && previous.collation && /^(?:CHAR|VARCHAR|(?:TINY|MEDIUM|LONG)?TEXT)\b/i.test(type)) {
					definition.push("CHARACTER SET", ident(String(previous.charset)), "COLLATE", ident(String(previous.collation)));
				}
				currentDefault = previous.defaultValue == null ? undefined : String(previous.defaultValue);
			}
			definition.push(change.nullable ? "NULL" : "NOT NULL");
			if (change.defaultValue !== undefined) {
				const timestamp = typeof change.defaultValue === "string" && change.defaultValue === currentDefault &&
					/^(?:DATETIME|TIMESTAMP)\b/i.test(type) && /^CURRENT_TIMESTAMP(?:\([0-6]?\))?$/i.test(change.defaultValue);
				definition.push("DEFAULT", change.defaultValue === null ? "NULL" : timestamp ? change.defaultValue : literal(change.defaultValue));
			}
			if (change.autoIncrement) definition.push("AUTO_INCREMENT");
			if (change.comment) definition.push("COMMENT", literal(change.comment));
			return prefix + operation + definition.join(" ");
		}
		case "dropColumn":
			return prefix + "DROP COLUMN " + ident(change.name);
		case "addIndex":
			return prefix + "ADD " + (change.unique ? "UNIQUE " : "") + "INDEX " + ident(change.name) + " (" + change.columns.map(ident).join(", ") + ")";
		case "dropIndex":
			return prefix + (change.name === "PRIMARY" ? "DROP PRIMARY KEY" : "DROP INDEX " + ident(change.name));
	}
}
