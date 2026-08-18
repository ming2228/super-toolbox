import nodeSqlParser from "node-sql-parser";
import {parserDatabase} from "./sqlTypes.js";
import type {SqlDialect, SqlSchema, SqlTable} from "./sqlTypes.js";

// node-sql-parser ships as CJS; a named `import {Parser}` fails Node's ESM
// interop in this project, so we go through the default export instead.
const {Parser} = nodeSqlParser as unknown as {Parser: new () => NodeSqlParser};

interface ParserSyntaxError extends Error {
	location?: {start?: {line?: number}};
}

interface NodeSqlParser {
	astify(sql: string, options: {database: string}): unknown;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
	return typeof v === "object" && v !== null;
}

export type SqlDiagnostic = {message: string; line: number | null};

export type SqlValidateResult = {ok: boolean; diagnostics: SqlDiagnostic[]};

function ok(): SqlValidateResult {
	return {ok: true, diagnostics: []};
}

function fail(diagnostics: SqlDiagnostic[]): SqlValidateResult {
	return {ok: diagnostics.length === 0, diagnostics};
}

function stripComments(sql: string): string {
	return sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--.*$/gm, "");
}

/** Blanks out string literal contents so a stray `;` inside a string isn't mistaken for a statement separator. */
function stripStringLiterals(sql: string): string {
	return sql.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

function hasMultipleStatements(sql: string): boolean {
	let trimmed = stripComments(stripStringLiterals(sql)).trim();
	if (trimmed.endsWith(";")) trimmed = trimmed.slice(0, -1).trim();
	return trimmed.includes(";");
}

function lineFromError(e: ParserSyntaxError): number | null {
	const fromLocation = e.location?.start?.line;
	if (typeof fromLocation === "number") return fromLocation;
	const match = /line\s+(\d+)/i.exec(e.message);
	if (match) return Number(match[1]);
	return null;
}

type TableRef = {db: unknown; table: string; as: string | null};

function isTableRef(v: unknown): v is TableRef {
	return isRecord(v) && typeof v.table === "string";
}

/** SELECT/DELETE use `.from`, INSERT/UPDATE use `.table`; both are arrays of the same table-ref shape. */
function tableEntriesOf(stmt: Json): TableRef[] {
	const from = Array.isArray(stmt.from) ? stmt.from : [];
	const table = Array.isArray(stmt.table) ? stmt.table : [];
	return [...from, ...table].filter(isTableRef);
}

type ColumnRef = {table: string | null; column: string};

function isColumnRefNode(v: unknown): v is {type: "column_ref"; table: unknown; column: unknown} {
	return isRecord(v) && v.type === "column_ref";
}

function collectColumnRefs(node: unknown, out: ColumnRef[]): void {
	if (Array.isArray(node)) {
		for (const item of node) collectColumnRefs(item, out);
		return;
	}
	if (!isRecord(node)) return;
	if (isColumnRefNode(node)) {
		const column = typeof node.column === "string" ? node.column : null;
		const table = typeof node.table === "string" ? node.table : null;
		if (column !== null) out.push({table, column});
		return;
	}
	for (const key of Object.keys(node)) {
		collectColumnRefs(node[key], out);
	}
}

function checkTablesAndColumns(stmt: Json, schema: SqlSchema, diagnostics: SqlDiagnostic[]): void {
	const schemaTablesByName = new Map<string, SqlTable>(schema.tables.map((t) => [t.name, t]));
	const tableEntries = tableEntriesOf(stmt);

	const tablesByRef = new Map<string, string>();
	const reportedMissingTables = new Set<string>();
	for (const entry of tableEntries) {
		const ref = entry.as ?? entry.table;
		tablesByRef.set(ref, entry.table);
		if (!schemaTablesByName.has(entry.table) && !reportedMissingTables.has(entry.table)) {
			reportedMissingTables.add(entry.table);
			diagnostics.push({message: `表不存在：${entry.table}`, line: null});
		}
	}

	const columnRefs: ColumnRef[] = [];
	collectColumnRefs(stmt.columns, columnRefs);
	collectColumnRefs(stmt.where, columnRefs);
	collectColumnRefs(stmt.groupby, columnRefs);
	collectColumnRefs(stmt.having, columnRefs);
	collectColumnRefs(stmt.orderby, columnRefs);
	collectColumnRefs(tableEntries.map((e) => (e as unknown as Json).on), columnRefs);

	const reportedMissingColumns = new Set<string>();
	const validTablesForUnqualified = [...new Set(tablesByRef.values())]
		.map((name) => schemaTablesByName.get(name))
		.filter((t): t is SqlTable => Boolean(t));

	for (const ref of columnRefs) {
		if (ref.column === "*") continue;
		if (ref.table !== null) {
			const realTable = tablesByRef.get(ref.table);
			if (!realTable) continue;
			const tableDef = schemaTablesByName.get(realTable);
			if (!tableDef) continue;
			if (!tableDef.columns.some((c) => c.name === ref.column)) {
				const key = `${ref.table}.${ref.column}`;
				if (!reportedMissingColumns.has(key)) {
					reportedMissingColumns.add(key);
					diagnostics.push({message: `列不存在：${ref.table}.${ref.column}`, line: null});
				}
			}
			continue;
		}
		if (validTablesForUnqualified.length !== 1) continue;
		const tableDef = validTablesForUnqualified[0];
		if (!tableDef.columns.some((c) => c.name === ref.column)) {
			if (!reportedMissingColumns.has(ref.column)) {
				reportedMissingColumns.add(ref.column);
				diagnostics.push({message: `列不存在：${ref.column}`, line: null});
			}
		}
	}
}

function checkInsertValueCount(stmt: Json, diagnostics: SqlDiagnostic[]): void {
	if (stmt.type !== "insert") return;
	const columns = stmt.columns;
	if (!Array.isArray(columns)) return;
	const valuesWrapper = stmt.values;
	const rows = isRecord(valuesWrapper) && Array.isArray(valuesWrapper.values) ? valuesWrapper.values : [];
	const firstRow = rows[0];
	const rowValues = isRecord(firstRow) && Array.isArray(firstRow.value) ? firstRow.value : null;
	if (rowValues === null) return;
	if (columns.length !== rowValues.length) {
		diagnostics.push({
			message: `INSERT 列数（${columns.length}）与值数（${rowValues.length}）不一致`,
			line: null
		});
	}
}

/**
 * Statically validates a single SQL statement against a project schema.
 * Only parses the given string with node-sql-parser — never connects to a
 * database.
 */
export function validateSql(sql: string, dialect: SqlDialect, schema: SqlSchema): SqlValidateResult {
	if (stripComments(sql).trim() === "") return ok();

	if (hasMultipleStatements(sql)) {
		return fail([{message: "一次只校验一条语句", line: null}]);
	}

	if (/^\s*EXPLAIN\s+ANALYZE\b/i.test(sql)) {
		return fail([{message: "不支持 EXPLAIN ANALYZE", line: null}]);
	}

	const parser = new Parser();
	let ast: unknown;
	try {
		ast = parser.astify(sql, {database: parserDatabase(dialect)});
	} catch (e) {
		const err = e as ParserSyntaxError;
		return fail([{message: `语法错误：${err.message}`, line: lineFromError(err)}]);
	}

	const stmt = Array.isArray(ast) ? ast[0] : ast;
	if (!isRecord(stmt)) return ok();

	const diagnostics: SqlDiagnostic[] = [];
	checkTablesAndColumns(stmt, schema, diagnostics);
	checkInsertValueCount(stmt, diagnostics);
	return fail(diagnostics);
}
