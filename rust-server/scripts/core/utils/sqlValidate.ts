import nodeSqlParser from "../../storage/parser.js";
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

function skipQuoted(sql: string, i: number, quote: string): number {
	i++;
	while (i < sql.length) {
		if (sql[i] === quote && sql[i + 1] === quote) {
			i += 2;
			continue;
		}
		if (sql[i] === "\\" && quote === "'") {
			i += 2;
			continue;
		}
		if (sql[i] === quote) return i + 1;
		i++;
	}
	return sql.length;
}

function lineAt(sql: string, index: number): number {
	let line = 1;
	const end = Math.min(index, sql.length);
	for (let i = 0; i < end; i++) {
		if (sql[i] === "\n") line++;
	}
	return line;
}

function firstNonSpace(sql: string, from: number): number {
	let i = from;
	while (i < sql.length && /\s/.test(sql[i])) i++;
	return i < sql.length ? i : from;
}

type StatementSlice = {text: string; startLine: number};

/** Splits on `;` outside strings/comments. Trailing empty/comment-only slices are dropped. */
function splitStatements(sql: string): StatementSlice[] {
	const raw: {text: string; start: number}[] = [];
	let start = 0;
	let i = 0;
	while (i < sql.length) {
		if (sql.startsWith("--", i)) {
			const nl = sql.indexOf("\n", i);
			i = nl < 0 ? sql.length : nl + 1;
			continue;
		}
		if (sql.startsWith("/*", i)) {
			const end = sql.indexOf("*/", i + 2);
			i = end < 0 ? sql.length : end + 2;
			continue;
		}
		const ch = sql[i];
		if (ch === "#" && sql[i + 1] !== "{") {
			const nl = sql.indexOf("\n", i);
			i = nl < 0 ? sql.length : nl + 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			i = skipQuoted(sql, i, ch);
			continue;
		}
		if (ch === ";") {
			raw.push({text: sql.slice(start, i), start});
			start = i + 1;
			i++;
			continue;
		}
		i++;
	}
	raw.push({text: sql.slice(start), start});
	return raw
		.map((s) => ({text: s.text, startLine: lineAt(sql, firstNonSpace(sql, s.start))}))
		.filter((s) => stripComments(s.text).trim() !== "");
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

function isStatementNode(v: Json): boolean {
	return v.type === "select" || v.type === "update" || v.type === "insert" || v.type === "delete";
}

function collectColumnRefs(node: unknown, out: ColumnRef[], nested: Json[]): void {
	if (Array.isArray(node)) {
		for (const item of node) collectColumnRefs(item, out, nested);
		return;
	}
	if (!isRecord(node)) return;
	if (isStatementNode(node)) {
		nested.push(node);
		return;
	}
	if (isColumnRefNode(node)) {
		const column = typeof node.column === "string" ? node.column : null;
		const table = typeof node.table === "string" ? node.table : null;
		if (column !== null) out.push({table, column});
		return;
	}
	for (const key of Object.keys(node)) {
		collectColumnRefs(node[key], out, nested);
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
	const nested: Json[] = [];
	collectColumnRefs(stmt.columns, columnRefs, nested);
	collectColumnRefs(stmt.where, columnRefs, nested);
	collectColumnRefs(stmt.groupby, columnRefs, nested);
	collectColumnRefs(stmt.having, columnRefs, nested);
	collectColumnRefs(stmt.orderby, columnRefs, nested);
	collectColumnRefs(stmt.set, columnRefs, nested);
	collectColumnRefs(tableEntries.map((e) => (e as unknown as Json).on), columnRefs, nested);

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

	for (const sub of nested) {
		checkTablesAndColumns(sub, schema, diagnostics);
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
 * Statically validates one or more SQL statements against a project schema.
 * Only parses the given string with node-sql-parser — never connects to a
 * database.
 */
export function validateSql(sql: string, dialect: SqlDialect, schema: SqlSchema): SqlValidateResult {
	if (stripComments(sql).trim() === "") return ok();

	const statements = splitStatements(sql);
	if (statements.length === 0) return ok();

	const parser = new Parser();
	const diagnostics: SqlDiagnostic[] = [];

	for (const {text, startLine} of statements) {
		if (/^\s*EXPLAIN\s+ANALYZE\b/i.test(text)) {
			diagnostics.push({message: "不支持 EXPLAIN ANALYZE", line: startLine});
			continue;
		}

		let ast: unknown;
		try {
			ast = parser.astify(text, {database: parserDatabase(dialect)});
		} catch (e) {
			const err = e as ParserSyntaxError;
			const line = lineFromError(err);
			diagnostics.push({
				message: `语法错误：${err.message}`,
				line: line != null ? line + startLine - 1 : startLine
			});
			continue;
		}

		const stmts = Array.isArray(ast) ? ast : [ast];
		for (const stmt of stmts) {
			if (!isRecord(stmt)) continue;
			const before = diagnostics.length;
			checkTablesAndColumns(stmt, schema, diagnostics);
			checkInsertValueCount(stmt, diagnostics);
			for (let i = before; i < diagnostics.length; i++) {
				if (diagnostics[i].line == null) diagnostics[i].line = startLine;
			}
		}
	}

	return fail(diagnostics);
}
