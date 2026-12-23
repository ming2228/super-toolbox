import nodeSqlParser from "../../storage/parser.js";
import {parserDatabase} from "./sqlTypes.js";
import type {SqlColumn, SqlDialect, SqlForeignKey, SqlForeignKeyAction, SqlIndex, SqlSchema, SqlTable} from "./sqlTypes.js";

// node-sql-parser ships as CJS; a named `import {Parser}` fails Node's ESM
// interop in this project, so we go through the default export instead.
const {Parser} = nodeSqlParser as unknown as {Parser: new () => NodeSqlParser};

interface NodeSqlParser {
	astify(sql: string, options: {database: string}): unknown;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
	return typeof v === "object" && v !== null;
}

function ddlParseError(message: string): Error & {statusCode: number} {
	return Object.assign(new Error(`DDL 解析失败：${message}`), {statusCode: 400});
}

/** 提取标识符文本，兼容 mysql（普通字符串）与 pgsql（`{expr:{value}}`）等形状。 */
function identText(node: unknown): string {
	if (typeof node === "string") return node;
	if (isRecord(node)) {
		if (typeof node.name !== "undefined") return identText(node.name);
		if (typeof node.expr !== "undefined") return identText(node.expr);
		if (typeof node.value !== "undefined") return String(node.value);
	}
	throw ddlParseError(`无法解析的标识符：${JSON.stringify(node)}`);
}

function columnRefName(ref: unknown): string {
	if (!isRecord(ref)) throw ddlParseError(`无法解析的列引用：${JSON.stringify(ref)}`);
	// Normal shape: {type:"column_ref", column: ...}.
	// sqlite's CREATE INDEX with a quoted column skips the column_ref wrapper
	// and gives {type:"double_quote_string", value: "..."} directly.
	if (typeof ref.column !== "undefined") return identText(ref.column);
	if (typeof ref.value !== "undefined") return String(ref.value);
	throw ddlParseError(`无法解析的列引用：${JSON.stringify(ref)}`);
}

function quoteIdent(name: string, dialect: SqlDialect): string {
	if (dialect === "mysql") return `\`${name}\``;
	return `"${name}"`;
}

function escapeSingleQuotes(value: string): string {
	return value.replace(/'/g, "''");
}

function unescapeSingleQuotes(value: string): string {
	return value.replace(/''/g, "'");
}

/** True when `columns` contains exactly the same set of names as `primaryKey` (order-insensitive). */
function isSameColumnSet(columns: string[], primaryKey: string[]): boolean {
	if (columns.length !== primaryKey.length) return false;
	const pkSet = new Set(primaryKey);
	return columns.every((c) => pkSet.has(c));
}

function isNumericLiteral(value: string): boolean {
	return /^-?\d+(\.\d+)?$/.test(value);
}

function defaultValueToDdl(value: string): string {
	if (isNumericLiteral(value)) return value;
	return `'${escapeSingleQuotes(value)}'`;
}

function stripSurroundingQuotes(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return unescapeSingleQuotes(trimmed.slice(1, -1));
	}
	return trimmed;
}

function columnDefinitionDdl(column: SqlColumn, dialect: SqlDialect): string {
	const parts = [quoteIdent(column.name, dialect), column.type, column.nullable ? "NULL" : "NOT NULL"];
	if (column.defaultValue !== null) {
		parts.push(`DEFAULT ${defaultValueToDdl(column.defaultValue)}`);
	}
	if (dialect !== "sqlite" && column.comment) {
		parts.push(`COMMENT '${escapeSingleQuotes(column.comment)}'`);
	}
	return parts.join(" ");
}

function foreignKeyDdl(fk: SqlForeignKey, dialect: SqlDialect): string {
	const cols = fk.columns.map((c) => quoteIdent(c, dialect)).join(", ");
	const refCols = fk.refColumns.map((c) => quoteIdent(c, dialect)).join(", ");
	return (
		`CONSTRAINT ${quoteIdent(fk.name, dialect)} FOREIGN KEY (${cols}) ` +
		`REFERENCES ${quoteIdent(fk.refTable, dialect)} (${refCols}) ` +
		`ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`
	);
}

function tableCreateDdl(table: SqlTable, dialect: SqlDialect): string {
	const lines: string[] = [];
	for (const column of table.columns) {
		lines.push(columnDefinitionDdl(column, dialect));
	}
	if (table.primaryKey.length) {
		lines.push(`PRIMARY KEY (${table.primaryKey.map((c) => quoteIdent(c, dialect)).join(", ")})`);
	}
	for (const index of table.indexes) {
		if (!index.unique) continue;
		const cols = index.columns.map((c) => quoteIdent(c, dialect)).join(", ");
		if (dialect === "mysql") {
			lines.push(`UNIQUE KEY ${quoteIdent(index.name, dialect)} (${cols})`);
		} else {
			lines.push(`CONSTRAINT ${quoteIdent(index.name, dialect)} UNIQUE (${cols})`);
		}
	}
	if (dialect === "mysql") {
		for (const index of table.indexes) {
			if (index.unique) continue;
			const cols = index.columns.map((c) => quoteIdent(c, dialect)).join(", ");
			lines.push(`KEY ${quoteIdent(index.name, dialect)} (${cols})`);
		}
	}
	for (const fk of table.foreignKeys) {
		lines.push(foreignKeyDdl(fk, dialect));
	}

	const body = lines.map((l) => `\t${l}`).join(",\n");
	const tableName = quoteIdent(table.name, dialect);
	let ddl = `CREATE TABLE ${tableName} (\n${body}\n)`;
	if (dialect !== "sqlite" && table.comment) {
		ddl += ` COMMENT='${escapeSingleQuotes(table.comment)}'`;
	}
	return `${ddl};`;
}

function nonUniqueIndexDdl(table: SqlTable, index: SqlIndex, dialect: SqlDialect): string {
	const cols = index.columns.map((c) => quoteIdent(c, dialect)).join(", ");
	return `CREATE INDEX ${quoteIdent(index.name, dialect)} ON ${quoteIdent(table.name, dialect)} (${cols});`;
}

export function schemaToDdl(schema: SqlSchema, dialect: SqlDialect): string {
	const tableStatements = schema.tables.map((table) => tableCreateDdl(table, dialect));
	const statements = [...tableStatements];

	if (dialect !== "mysql") {
		for (const table of schema.tables) {
			for (const index of table.indexes) {
				if (index.unique) continue;
				statements.push(nonUniqueIndexDdl(table, index, dialect));
			}
		}
	}

	return statements.join("\n\n") + "\n";
}

function extractDefaultValue(defaultVal: unknown): string | null {
	if (!isRecord(defaultVal)) return null;
	const v = defaultVal.value;
	if (!isRecord(v)) return null;
	if (v.type === "null") return null;
	if (v.type === "single_quote_string" || v.type === "double_quote_string") {
		return unescapeSingleQuotes(String(v.value));
	}
	if (v.type === "number") return String(v.value);
	if (typeof v.value !== "undefined") return String(v.value);
	return null;
}

function extractColumnType(definition: unknown): string {
	if (!isRecord(definition)) throw ddlParseError(`无法解析的列类型：${JSON.stringify(definition)}`);
	const dataType = String(definition.dataType);
	const length = definition.length;
	const scale = definition.scale;
	if (typeof length === "number" && typeof scale === "number") {
		return `${dataType}(${length},${scale})`;
	}
	if (typeof length === "number") {
		return `${dataType}(${length})`;
	}
	return dataType;
}

function isNullable(nullable: unknown): boolean {
	if (!isRecord(nullable)) return true;
	return nullable.type !== "not null";
}

function extractComment(commentNode: unknown): string {
	if (!isRecord(commentNode)) return "";
	const value = commentNode.value;
	if (!isRecord(value)) return "";
	return unescapeSingleQuotes(String(value.value ?? ""));
}

function extractForeignKeyAction(onAction: unknown, kind: "on delete" | "on update"): SqlForeignKeyAction {
	if (Array.isArray(onAction)) {
		for (const entry of onAction) {
			if (isRecord(entry) && entry.type === kind && isRecord(entry.value)) {
				return String(entry.value.value).toUpperCase() as SqlForeignKeyAction;
			}
		}
	}
	return "NO ACTION";
}

function tableNameFromCreate(node: Json): string {
	const table = node.table;
	if (Array.isArray(table) && isRecord(table[0])) return String(table[0].table);
	if (isRecord(table)) return String(table.table);
	throw ddlParseError(`无法解析表名：${JSON.stringify(table)}`);
}

function buildTableFromCreateTable(node: Json): SqlTable {
	const name = tableNameFromCreate(node);
	const columns: SqlColumn[] = [];
	const primaryKey: string[] = [];
	const indexes: SqlIndex[] = [];
	const foreignKeys: SqlForeignKey[] = [];

	const defs = Array.isArray(node.create_definitions) ? node.create_definitions : [];
	for (const rawDef of defs) {
		if (!isRecord(rawDef)) continue;
		if (rawDef.resource === "column") {
			const columnRef = rawDef.column;
			const colName = isRecord(columnRef) ? identText(columnRef.column) : "";
			columns.push({
				name: colName,
				type: extractColumnType(rawDef.definition),
				nullable: isNullable(rawDef.nullable),
				comment: extractComment(rawDef.comment),
				defaultValue: extractDefaultValue(rawDef.default_val)
			});
			continue;
		}
		if (rawDef.resource === "constraint" && rawDef.constraint_type === "primary key") {
			const cols = Array.isArray(rawDef.definition) ? rawDef.definition.map(columnRefName) : [];
			primaryKey.push(...cols);
			continue;
		}
		if (rawDef.resource === "constraint" && String(rawDef.constraint_type).toLowerCase().startsWith("unique")) {
			const cols = Array.isArray(rawDef.definition) ? rawDef.definition.map(columnRefName) : [];
			const indexName =
				(typeof rawDef.constraint === "string" && rawDef.constraint) ||
				(typeof rawDef.index === "string" && rawDef.index) ||
				`idx_${name}_${cols.join("_")}`;
			indexes.push({name: indexName, columns: cols, unique: true});
			continue;
		}
		if (rawDef.resource === "constraint" && rawDef.constraint_type === "FOREIGN KEY") {
			const cols = Array.isArray(rawDef.definition) ? rawDef.definition.map(columnRefName) : [];
			const ref = rawDef.reference_definition;
			if (!isRecord(ref)) continue;
			const refCols = Array.isArray(ref.definition) ? ref.definition.map(columnRefName) : [];
			const refTable = tableNameFromCreate(ref);
			foreignKeys.push({
				name: typeof rawDef.constraint === "string" ? rawDef.constraint : `fk_${name}_${cols.join("_")}`,
				columns: cols,
				refTable,
				refColumns: refCols,
				onDelete: extractForeignKeyAction(ref.on_action, "on delete"),
				onUpdate: extractForeignKeyAction(ref.on_action, "on update")
			});
			continue;
		}
		if (rawDef.resource === "index") {
			const cols = Array.isArray(rawDef.definition) ? rawDef.definition.map(columnRefName) : [];
			const indexName = typeof rawDef.index === "string" ? rawDef.index : `idx_${name}_${cols.join("_")}`;
			indexes.push({name: indexName, columns: cols, unique: false});
		}
	}

	let comment = "";
	if (Array.isArray(node.table_options)) {
		for (const opt of node.table_options) {
			if (isRecord(opt) && opt.keyword === "comment" && typeof opt.value === "string") {
				comment = stripSurroundingQuotes(opt.value);
			}
		}
	}

	return {
		name,
		comment,
		columns,
		primaryKey: primaryKey.filter((c, i) => primaryKey.indexOf(c) === i),
		indexes: indexes.filter((idx) => !isSameColumnSet(idx.columns, primaryKey)),
		foreignKeys
	};
}

function applyCreateIndexStatement(node: Json, tablesByName: Map<string, SqlTable>): void {
	const tableRef = node.table;
	const tableName = isRecord(tableRef) ? String(tableRef.table) : "";
	const table = tablesByName.get(tableName);
	if (!table) return;

	const indexNameRaw = node.index;
	const indexName = typeof indexNameRaw === "string" ? indexNameRaw : identText(indexNameRaw);
	const cols = Array.isArray(node.index_columns) ? node.index_columns.map(columnRefName) : [];
	const unique = node.index_type === "unique";

	if (table.primaryKey.length && isSameColumnSet(cols, table.primaryKey)) return;
	table.indexes.push({name: indexName, columns: cols, unique});
}

export function ddlToSchema(ddl: string, dialect: SqlDialect): SqlSchema {
	const parser = new Parser();
	let ast: unknown;
	try {
		ast = parser.astify(ddl, {database: parserDatabase(dialect)});
	} catch (e) {
		throw ddlParseError((e as Error).message);
	}

	const list = Array.isArray(ast) ? ast : [ast];
	const tables: SqlTable[] = [];
	const tablesByName = new Map<string, SqlTable>();

	for (const stmt of list) {
		if (!isRecord(stmt) || stmt.type !== "create") continue;
		if (stmt.keyword === "table") {
			const table = buildTableFromCreateTable(stmt);
			tables.push(table);
			tablesByName.set(table.name, table);
		}
	}

	for (const stmt of list) {
		if (!isRecord(stmt) || stmt.type !== "create" || stmt.keyword !== "index") continue;
		applyCreateIndexStatement(stmt, tablesByName);
	}

	return {tables};
}
