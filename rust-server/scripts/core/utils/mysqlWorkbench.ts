import nodeSqlParser from "../../storage/parser.js";
import type {Connection, MysqlValue} from "../../storage/databases.js";

export type GuardedMysqlStatement = {
	sql: string;
	summary: string;
	check?: () => Promise<void>;
	completed?: () => void | Promise<void>;
};

type MysqlStatementResult = {
	statement: number;
	part: number;
	summary: string;
	readOnly: true;
	columns?: string[];
	columnTypes?: string[];
	rows?: MysqlValue[][];
	rowCount?: number;
	truncated?: boolean;
	truncationReason?: string;
	affectedRows?: number;
};

/** MCP sessions use the workbench in storage/workbench.js, including raw binary cells. */
export type MysqlQueryResult = {batchId: string; results: MysqlStatementResult[]; elapsedMs: number; pendingTransaction: boolean};
type MysqlTask = {taskId: string; status: "running" | "stopping" | "completed" | "stopped" | "failed"; error?: string};

export interface MysqlWorkbench {
	task(id: string, key: string, taskId: string, action: "status" | "stop" | "result"): MysqlTask | (MysqlTask & MysqlQueryResult);
	release(id: string, key: string): void;
	page(id: string, key: string, batch: string, index: number, page: number, size: number):
		{rows: MysqlValue[][]; total: number; readOnly: true};
	query(id: string, key: string, sql: string, database: string | undefined, guard: {
		taskId?: string;
		existingSession: boolean;
		verify(): void;
		prepare(conn: Connection): Promise<GuardedMysqlStatement[]>;
	}): Promise<MysqlQueryResult | MysqlTask>;
}

export function databaseError(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
}

export class MysqlQuerySessionClosed extends Error {
	readonly statusCode = 409;

	constructor() {
		super("会话已断开，未提交的事务已回滚");
	}
}

const parser = new nodeSqlParser.Parser();
export const mysqlReadFunctions = new Set(("ABS ACOS ASCII ASIN ATAN AVG BIN BIT_COUNT CAST CEIL CEILING CHAR CHAR_LENGTH COALESCE CONCAT CONCAT_WS " +
	"CONVERT COS COUNT CRC32 CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER CURDATE CURTIME DATABASE DATE DATE_ADD DATE_DIFF DATE_FORMAT EXISTS " +
	"DATE_SUB DATEDIFF DAY DAYOFMONTH DAYOFWEEK DAYOFYEAR EXP EXTRACT FLOOR FROM_UNIXTIME GREATEST GROUP_CONCAT HEX HOUR IF IFNULL " +
	"JSON_ARRAY JSON_ARRAYAGG JSON_CONTAINS JSON_EXTRACT JSON_LENGTH JSON_OBJECT JSON_OBJECTAGG JSON_UNQUOTE LCASE LEAST LEFT LENGTH " +
	"LN LOCATE LOG LOWER LPAD LTRIM MAX MD5 MIN MINUTE MOD MONTH NOW NULLIF OCTET_LENGTH POW POWER QUARTER RADIANS RAND REPLACE " +
	"REVERSE RIGHT ROUND ROW_NUMBER RPAD RTRIM SECOND SHA SHA1 SHA2 SIGN SIN SQRT STDDEV SUBSTR SUBSTRING SUBSTRING_INDEX SUM TAN RANK DENSE_RANK LAG LEAD " +
	"TIMESTAMP TIMESTAMPADD TIMESTAMPDIFF TRIM TRUNCATE UCASE UNHEX UNIX_TIMESTAMP UPPER UTC_DATE UTC_TIME UTC_TIMESTAMP VERSION WEEK YEAR").split(" "));

function queryNodesAreReadOnly(value: unknown): boolean {
	if (!value || typeof value !== "object") return true;
	const node = value as Record<string, unknown>;
	if (node.locking_read || (node.into as {position?: unknown} | undefined)?.position ||
		["assign", "insert", "update", "delete", "replace", "create", "alter", "drop", "set", "call"].includes(String(node.type)) ||
		node.operator === ":=") return false;
	if (node.type === "function" || node.type === "aggr_func" || node.type === "window_func") {
		const parts = typeof node.name === "string" ? [{value: node.name}] : (node.name as {name?: {value?: string}[]} | undefined)?.name;
		if (!parts || parts.length !== 1 || !mysqlReadFunctions.has(parts[0]?.value?.toUpperCase() ?? "")) return false;
	}
	return Object.values(node).every(queryNodesAreReadOnly);
}

const executableComment = /\/\*[!]|\/\*M!/i;

function readOnlyStatement(sql: string) {
	if (executableComment.test(sql)) return undefined;
	try {
		const ast = parser.astify(sql, {database: "MySQL"});
		const statement = Array.isArray(ast) ? ast.length === 1 ? ast[0] : undefined : ast;
		if (statement && ["select", "show", "desc", "describe", "explain"].includes(statement.type) &&
			queryNodesAreReadOnly(statement)) {
			const explain = statement as unknown as {type: string; expr?: {type: string}; analyze?: unknown};
			if (explain.type !== "explain" || (!explain.analyze && explain.expr?.type === "select")) return statement;
		}
	} catch {
		// Fail closed for grammar the parser cannot verify.
	}
	return undefined;
}

export function assertReadOnlySql(sql: string): void {
	if (executableComment.test(sql)) databaseError(403, "只读连接不允许使用可执行 SQL 注释");
	if (!readOnlyStatement(sql)) databaseError(403, "只读连接仅允许可验证的查询和元数据查看");
}

function usesSessionVariables(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const node = value as Record<string, unknown>;
	return node.type === "var" || Object.values(node).some(usesSessionVariables);
}

function containsIndirectSource(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const {type} = value as {type?: string};
	return type === "select" || type === "aggr_func" || type === "window_func" ||
		Object.values(value).some(containsIndirectSource);
}

export {readOnlyStatement, usesSessionVariables, containsIndirectSource};
