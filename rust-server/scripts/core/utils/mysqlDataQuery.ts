import mysql, {type Connection} from "../../storage/databases.js";
import type {MysqlConnectionConfig} from "../types/dbMigrate.js";
import {fetchTableColumnNames, toPoolOptions} from "./mysqlMigrateService.js";

/** Trim whitespace and strip trailing semicolons so SQL can be wrapped as a derived table. */
export function normalizeUserSql(sql: string): string {
	return sql.trim().replace(/;+\s*$/, "").trim();
}

/** Remove block and line SQL comments (lightweight; not a full lexer). */
export function stripSqlComments(sql: string): string {
	let out = "";
	let i = 0;
	while (i < sql.length) {
		if (sql.startsWith("/*", i)) {
			const end = sql.indexOf("*/", i + 2);
			i = end === -1 ? sql.length : end + 2;
			continue;
		}
		if (sql.startsWith("--", i)) {
			const end = sql.indexOf("\n", i + 2);
			i = end === -1 ? sql.length : end + 1;
			continue;
		}
		out += sql[i];
		i++;
	}
	return out;
}

function firstSignificantKeyword(sql: string): string | null {
	const stripped = stripSqlComments(sql).trim();
	const match = stripped.match(/^([A-Za-z_]+)/);
	return match ? match[1].toUpperCase() : null;
}

export function assertSingleSelectQuery(sql: string): void {
	const trimmed = normalizeUserSql(sql);
	if (!trimmed) {
		throw new Error("SQL 不能为空");
	}
	if (/;\s*\S/.test(sql.trim())) {
		throw new Error("仅允许一条 SELECT 语句，不支持多语句");
	}
	const keyword = firstSignificantKeyword(trimmed);
	if (keyword !== "SELECT" && keyword !== "WITH") {
		throw new Error("仅允许 SELECT 或 WITH … SELECT 查询");
	}
}

/** Trailing outer LIMIT only; inner LIMITs in subqueries are ignored (see stripOuterLimit). */
const TRAILING_LIMIT_OFFSET = /\s+LIMIT\s+\S+\s+OFFSET\s+\S+\s*$/i;
const TRAILING_LIMIT_NUMERIC = /\s+LIMIT\s+(\d+)\s*$/i;
const TRAILING_LIMIT_ANY = /\s+LIMIT\b(?:\s+\S+)?\s*$/i;

export function parseUserLimit(sql: string): number | null {
	if (TRAILING_LIMIT_OFFSET.test(sql)) {
		throw new Error(
			"不支持 LIMIT … OFFSET …，请改用 WHERE 条件筛选行，或仅使用常量 LIMIT（不含 OFFSET）"
		);
	}
	const match = sql.match(TRAILING_LIMIT_NUMERIC);
	if (match) {
		return Number(match[1]);
	}
	if (TRAILING_LIMIT_ANY.test(sql)) {
		throw new Error("LIMIT 必须是常量数值，例如 LIMIT 100");
	}
	return null;
}

export function stripOuterLimit(sql: string): string {
	return sql.replace(/\s+LIMIT\s+\d+\s*$/i, "");
}

/** Probe result-set column names for a SELECT via LIMIT 0 (no rows). */
export async function probeQueryColumnNames(conn: Connection, userSql: string): Promise<string[]> {
	const normalized = normalizeUserSql(userSql);
	const probeSql = `SELECT * FROM (${normalized}) AS \`_mig_probe\` LIMIT 0`;
	const [rows, fields] = await conn.query(probeSql);
	void rows;
	return (fields as {name: string}[]).map((f) => f.name);
}

export function intersectColumns(
	left: string[],
	right: string[]
): {mapped: string[]; extra: string[]; missing: string[]} {
	const rightSet = new Set(right);
	const leftSet = new Set(left);
	const mapped = left.filter((col) => rightSet.has(col));
	const extra = left.filter((col) => !rightSet.has(col));
	const missing = right.filter((col) => !leftSet.has(col));
	return {mapped, extra, missing};
}

export function evaluateQueryColumnsAgainstSource(
	queryColumns: string[],
	sourceColumns: string[]
): {mappedColumns: string[]; extraColumns: string[]; missingColumns: string[]} {
	const {mapped, extra, missing} = intersectColumns(queryColumns, sourceColumns);
	if (mapped.length === 0) {
		throw new Error("查询结果没有与源表匹配的字段");
	}
	return {mappedColumns: mapped, extraColumns: extra, missingColumns: missing};
}

export type ValidateDataQueryResult = {
	ok: true;
	mappedColumns: string[];
	extraColumns: string[];
	missingColumns: string[];
	userLimit: number | null;
};

export async function validateDataQuery(
	cfg: MysqlConnectionConfig,
	table: string,
	sql: string
): Promise<ValidateDataQueryResult> {
	const trimmed = normalizeUserSql(sql);
	if (!trimmed) throw new Error("SQL 不能为空");
	assertSingleSelectQuery(sql);
	const userLimit = parseUserLimit(trimmed);

	const conn = await mysql.createConnection(toPoolOptions(cfg));
	try {
		const sourceColumns = await fetchTableColumnNames(conn, cfg.database, table);
		const base = userLimit != null ? stripOuterLimit(trimmed) : trimmed;
		const queryColumns = await probeQueryColumnNames(conn, base);
		const cols = evaluateQueryColumnsAgainstSource(queryColumns, sourceColumns);
		return {ok: true, ...cols, userLimit};
	} finally {
		await conn.end();
	}
}

export function filterRowToColumns(
	row: Record<string, unknown>,
	columns: string[]
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const col of columns) {
		if (Object.prototype.hasOwnProperty.call(row, col)) {
			out[col] = row[col];
		}
	}
	return out;
}

/**
 * Wrap user SQL as a derived table for server-side batch pagination.
 * Caller should use parseUserLimit to cap total rows; when userLimit !== null,
 * strip the outer LIMIT via stripOuterLimit before calling so pagination
 * controls the row count instead of the user's LIMIT clause.
 */
export function buildDataQueryBatchSql(
	userSql: string,
	offset: number,
	limit: number
): {sql: string; params: number[]} {
	const normalized = normalizeUserSql(userSql);
	const sql = `SELECT * FROM (${normalized}) AS \`_mig_q\` LIMIT ? OFFSET ?`;
	return {sql, params: [limit, offset]};
}
