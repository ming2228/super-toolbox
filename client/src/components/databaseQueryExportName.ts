import type {DatabaseResultSet} from "../../../shared/databaseManager.ts";
import {mysqlTokens, type Token} from "./quickSql/mysqlScope.ts";

function hasOtherQuery(tokens: Token[]): boolean {
	return tokens.some(token => ["select", "union", "intersect", "except", "join", "straight_join", ";"].includes(token.key)
		|| (token.children && hasOtherQuery(token.children)));
}

// Projected columns alone cannot distinguish SELECT a.* FROM a JOIN b from a single table.
function singleTable(sql: string) {
	if (sql.includes("/*!")) return; // MySQL can execute clauses inside version comments.
	let tokens = mysqlTokens(sql, 0) ?? [];
	if (tokens.at(-1)?.key === ";") tokens.pop();
	while (tokens.length === 1 && tokens[0].children) tokens = tokens[0].children;
	if (tokens[0]?.key !== "select") return;
	const from = tokens.findIndex(token => token.key === "from");
	if (from < 0 || hasOtherQuery(tokens.slice(1, from))) return;
	let i = from + 1;
	// CodeMirror splits data$log and 2020logs, and can group .2020 as a number.
	// Read exactly one identifier at the token offset, then resume clause checks.
	const pattern = /`((?:``|[^`])+)`|[\w$\u0080-\uffff]+/y;
	function identifier(offset = tokens[i]?.from) {
		if (offset === undefined) return;
		pattern.lastIndex = offset;
		const match = pattern.exec(sql);
		if (!match || /^\d+$/.test(match[0])) return;
		while (tokens[i]?.from < pattern.lastIndex) i++;
		return match[1]?.replaceAll("``", "`") ?? match[0];
	}
	let name = identifier();
	if (!name) return;
	if (tokens[i]?.key.startsWith(".")) {
		const dot = tokens[i];
		if (dot.key === ".") i++;
		name = identifier(dot.key === "." ? tokens[i]?.from : dot.from + 1);
	} else if (name.toLowerCase() === "dual" && tokens[from + 1].key === "dual") return;
	if (hasOtherQuery(tokens.slice(i))) return;
	for (; i < tokens.length; i++) {
		const key = tokens[i].key;
		if (["where", "group", "having", "window", "order", "limit", "for", "lock", "into"].includes(key)) break;
		if (key === "," || key === "from" || key === ".") return;
		if (key === "(" && !["partition", "index", "key"].includes(tokens[i - 1].key)) return;
	}
	return name;
}

export function queryExportName(item: Pick<DatabaseResultSet, "statement" | "sql" | "rowSource">) {
	return item.rowSource?.table || (item.sql && singleTable(item.sql)) || `查询结果-${item.statement}`;
}
