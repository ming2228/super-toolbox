import {mysqlIdentifier, MysqlQueryBatch, type Token} from "./mysqlQueryBatch.js";

type WritePlan = {
	action: string; database?: string; table?: string; reason: string; confirmation: string;
	countSql?: string; previewSql?: string; forceHigh?: boolean;
};

function high(action: string, reason: string, target?: {database?: string; table: string}): WritePlan {
	const confirmation = target && ["DROP", "TRUNCATE"].includes(action) ? target.table : action;
	return {action, ...target, reason, confirmation, forceHigh: true};
}

const quote = (name: string) => "`" + name.replaceAll("`", "``") + "`";
const identifier = (token?: Token) => mysqlIdentifier(token?.text ?? "", false);

// Only render identifiers and scalar literals we recognize. Never splice an arbitrary
// expression, a hint, or the original SET clause into a preflight SELECT.
class Cursor {
	index = 0;
	tokens: Token[];

	constructor(tokens: Token[]) {
		this.tokens = tokens;
	}

	get current() { return this.tokens[this.index]; }
	get key() { return this.current?.keyword; }

	take(...keys: string[]) {
		if (this.current && keys.includes(this.current.keyword)) return this.tokens[this.index++]!.keyword;
	}

	name() {
		const name = identifier(this.current);
		if (name) this.index++;
		return name;
	}

	target() {
		const first = this.name();
		if (!first) return;
		if (!this.take(".")) return {table: first};
		const table = this.name();
		if (table) return {database: first, table};
	}

	column() {
		// Bare temporal expressions and numeric literals must never become quoted columns.
		if (/^\d/.test(this.key ?? "") || this.take("TRUE", "FALSE", "NULL", "CURRENT_DATE", "CURRENT_TIME",
			"CURRENT_TIMESTAMP", "CURRENT_USER", "LOCALTIME", "LOCALTIMESTAMP", "UTC_DATE", "UTC_TIME", "UTC_TIMESTAMP")) return;
		const first = this.name();
		if (!first) return;
		let result = quote(first);
		while (this.take(".")) {
			const next = this.name();
			if (!next) return;
			result += "." + quote(next);
		}
		return result;
	}

	literal() {
		const value = this.take("TRUE", "FALSE", "NULL");
		if (value) return value;
		if (this.current?.text.startsWith("'")) return this.tokens[this.index++]!.text;
		const sign = this.take("-", "+") ?? "";
		if (!/^\d+$/.test(this.key ?? "")) return;
		let number = sign + this.tokens[this.index++]!.text;
		if (this.take(".")) {
			if (!/^\d+$/.test(this.key ?? "")) return;
			number += "." + this.tokens[this.index++]!.text;
		}
		return number;
	}

	operator() {
		const first = this.take("=", "<", ">", "!");
		if (!first || first === "=") return first;
		if (this.take("=")) return first === "<" && this.take(">") ? "<=>" : first + "=";
		if (first === "<" && this.take(">")) return "<>";
		if (first !== "!") return first;
	}

	atom(): {sql: string; broad: boolean} | undefined {
		const constant = this.literal();
		if (constant) {
			const op = this.operator();
			if (!op) return {sql: constant, broad: true};
			const right = this.literal();
			if (right) return {sql: constant + " " + op + " " + right, broad: true};
			return;
		}
		const left = this.column();
		if (!left) return;
		if (this.take("IS")) {
			const not = this.take("NOT");
			if (this.take("NULL")) return {sql: left + (not ? " IS NOT NULL" : " IS NULL"), broad: !!not};
			return;
		}
		if (this.take("IN")) {
			if (!this.take("(")) return;
			const values = [];
			do {
				const value = this.literal();
				if (!value) return;
				values.push(value);
			} while (this.take(","));
			if (this.take(")")) return {sql: left + " IN (" + values.join(", ") + ")", broad: false};
			return;
		}
		if (this.take("BETWEEN")) {
			const begin = this.literal();
			if (!begin || !this.take("AND")) return;
			const end = this.literal();
			if (end) return {sql: left + " BETWEEN " + begin + " AND " + end, broad: false};
			return;
		}
		const op = this.take("LIKE") ?? this.operator();
		if (!op) return;
		const right = this.literal();
		if (right) return {sql: left + " " + op + " " + right, broad:
			(op === "LIKE" && /^'%+'$/.test(right)) ||
			(Number(right) === 0 && [">", ">=", "!=", "<>"].includes(op)) ||
			(Number(right) === 1 && op === ">=")};
	}

	predicate(depth = 0): {sql: string; broad: boolean} | undefined {
		if (depth > 64) return;
		const parts = [];
		let broad = true;
		do {
			const nested = this.take("(");
			const item = nested ? this.predicate(depth + 1) : this.atom();
			if (!item || (nested && !this.take(")"))) return;
			parts.push(nested ? "(" + item.sql + ")" : item.sql);
			broad &&= item.broad;
		} while (this.take("AND"));
		// Disjunctions can cover the entire domain even for distinct comparisons.
		if (this.take("OR")) {
			const rest = this.predicate(depth + 1);
			if (rest) return {sql: parts.join(" AND ") + " OR " + rest.sql, broad: true};
			return;
		}
		return {sql: parts.join(" AND "), broad};
	}
}

function ddl(action: string, cursor: Cursor) {
	if (action === "DROP") {
		cursor.take("TEMPORARY");
		if (cursor.take("DATABASE", "SCHEMA")) return high(action, "会删除整个数据库及其中的所有表和数据。");
		if (!cursor.take("TABLE")) return high(action, "DROP 会移除数据库对象，可能影响数据、权限或依赖它的业务。");
		if (cursor.take("IF")) cursor.take("EXISTS");
		const target = cursor.target();
		return high(action, "DROP TABLE 会删除表结构和表内全部数据。", cursor.key === "," ? undefined : target);
	}
	if (action === "TRUNCATE") {
		cursor.take("TABLE");
		return high(action, "TRUNCATE 会清空整张表，通常无法回滚。", cursor.target());
	}
	if (action === "ALTER" && cursor.tokens.some(t => t.keyword === "TRUNCATE")) {
		return high(action, "ALTER TRUNCATE 会清空指定分区的数据。", cursor.take("TABLE") ? cursor.target() : undefined);
	}
	if (action === "ALTER" && cursor.tokens.some(t => t.keyword === "DROP")) {
		return high(action, "ALTER 包含 DROP 操作，可能删除字段、分区、索引或约束。", cursor.take("TABLE") ? cursor.target() : undefined);
	}
}

function planDml(action: string, cursor: Cursor) {
	const complex = high(action, "语句结构复杂，无法安全预估影响范围。");
	while (cursor.take("LOW_PRIORITY", "IGNORE", "QUICK")) { /* DML modifiers */ }
	if (action === "DELETE" && !cursor.take("FROM")) return complex;
	const target = cursor.target();
	if (!target) return complex;
	let source = (target.database ? quote(target.database) + "." : "") + quote(target.table);
	if (cursor.take("AS") || (cursor.current && !["SET", "WHERE", "ORDER", "LIMIT"].includes(cursor.key!))) {
		const alias = cursor.name();
		if (!alias) return complex;
		source += " AS " + quote(alias);
	}
	if (action === "UPDATE") {
		if (!cursor.take("SET")) return complex;
		while (cursor.current && (cursor.current.depth || !["WHERE", "ORDER", "LIMIT"].includes(cursor.current.keyword))) cursor.index++;
	}
	const unknown = {...complex, ...target};
	const filtered = cursor.take("WHERE");
	const predicate = filtered ? cursor.predicate() : undefined;
	if (filtered && !predicate) return unknown;
	if (predicate) source += " WHERE " + predicate.sql;
	const order = [];
	if (cursor.take("ORDER")) {
		if (!cursor.take("BY")) return unknown;
		do {
			const column = cursor.column();
			if (!column) return unknown;
			const direction = cursor.take("ASC", "DESC");
			order.push(column + (direction ? " " + direction : ""));
		} while (cursor.take(","));
	}
	let limit: number | undefined;
	if (cursor.take("LIMIT")) {
		if (!/^\d+$/.test(cursor.key ?? "")) return unknown;
		limit = Number(cursor.tokens[cursor.index++]!.text);
		if (!Number.isSafeInteger(limit)) return unknown;
	}
	if (cursor.current) return unknown;
	const reason = !filtered ? "没有 WHERE 条件，可能影响整张表。" :
		predicate?.broad ? "WHERE 条件可能恒成立或覆盖全部数据。" : "请核对写入条件和预计影响行数。";
	const count = limit === undefined ? "COUNT(*)" : "LEAST(COUNT(*), " + limit + ")";
	return {action, ...target, reason, confirmation: action, forceHigh: !filtered || !!predicate?.broad,
		countSql: "SELECT " + count + " AS affectedRows FROM " + source,
		previewSql: "SELECT * FROM " + source + (order.length ? " ORDER BY " + order.join(", ") : "") + " LIMIT " + Math.min(limit ?? 5, 5)};
}

function cteCommand(tokens: Token[]) {
	return tokens.find(t => !t.depth && ["DELETE", "UPDATE", "SELECT", "INSERT", "REPLACE", "TABLE", "VALUES"].includes(t.keyword))?.keyword;
}

export function mysqlWritePlan(sql: string, command: string, tokens?: Token[], start = 0): WritePlan | undefined {
	if (!tokens) {
		const batch = new MysqlQueryBatch(sql, {includeTokens: true, limitResults: false});
		const stmt = batch.next();
		if (!stmt?.tokens) return;
		if (batch.next()) return high("SQL", "语句包含多个操作，无法安全预估影响范围。");
		return mysqlWritePlan(stmt.originalSql, stmt.command, stmt.tokens, stmt.start);
	}
	if (tokens.some(t => t.keyword === ";")) return high("SQL", "复合语句无法安全预估影响范围。");
	const executable = tokens.some(t => t.keyword === "EXECUTABLE_COMMENT");
	if (executable) {
		// Version guards may include only a subset of fragments on this server.
		for (const token of tokens) {
			if (token.keyword !== "EXECUTABLE_COMMENT") continue;
			const hidden = /^\/\*M?!\d*\s*(UPDATE|DELETE|DROP|TRUNCATE)\b/i.exec(token.text);
			if (hidden) return high(hidden[1]!.toUpperCase(), "可执行注释包含潜在写入操作。");
			if (/\b(?:ALTER|WITH|EXPLAIN)\b[\s\S]*\b(?:UPDATE|DELETE|DROP|TRUNCATE)\b/i.test(token.text)) {
				return high("SQL", "可执行注释可能包含写入或结构变更。");
			}
		}
		const expanded = tokens.map(t => t.keyword === "EXECUTABLE_COMMENT" ?
			t.text.slice(0, -2).replace(/^\/\*M?!\d*/i, "") : t.text).join(" ");
		try {
			const batch = new MysqlQueryBatch(expanded, {includeTokens: true, limitResults: false});
			const inner = batch.next();
			if (batch.next() || inner?.tokens?.some(t => t.keyword === "EXECUTABLE_COMMENT")) {
				return high("SQL", "可执行注释包含多个操作或嵌套注释。");
			}
			const action = inner?.command === "WITH" ? cteCommand(inner.tokens ?? []) : inner?.command;
			if (action && (["UPDATE", "DELETE", "DROP", "TRUNCATE"].includes(action) ||
				(action === "ALTER" && inner?.tokens?.some(t => ["DROP","TRUNCATE"].includes(t.keyword))))) {
				return high(action, "可执行注释可能改变写入范围，无法安全预估。");
			}
		} catch { return high("SQL", "无法解析可执行注释。"); }
		tokens = tokens.filter(t => t.keyword !== "EXECUTABLE_COMMENT");
		command = tokens[0]?.keyword ?? "";
	}
	if (command === "EXPLAIN" && tokens[1]?.keyword === "ANALYZE") {
		const write = tokens.find(t => !t.depth && ["UPDATE", "DELETE", "SELECT"].includes(t.keyword));
		if (write && write.keyword !== "SELECT") return high(write.keyword, "EXPLAIN ANALYZE 可能实际执行写入。");
	}
	const cursor = new Cursor(tokens);
	if (command === "WITH") {
		const main = cteCommand(tokens);
		if (main && ["DELETE", "UPDATE"].includes(main)) return high(main, "包含公用表表达式，无法安全预估影响范围。");
		return;
	}
	cursor.index++;
	if (command !== "UPDATE" && command !== "DELETE") return ddl(command, cursor);
	if (executable || sql.includes("\\") || tokens.some(t => t.depth < 0 || t.start < start || t.end > start + sql.length)) {
		return high(command, "无法安全解析写入条件。");
	}
	return planDml(command, cursor);
}
