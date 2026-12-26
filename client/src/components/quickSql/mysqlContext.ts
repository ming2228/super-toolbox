import {mysqlTokens, startsQuery, type Token} from "./mysqlScope.ts";

export type Context = {
	kind: "statement" | "table" | "database" | "expression" | "column" | "using" | "keyword" | "qualified";
	keywords?: string[];
	functions?: "scalar" | "aggregate" | "all";
	qualifier?: Token;
	unqualified?: boolean;
	catalog?: string;
	// Positions in the active query's "before" text, excluding trailing comments.
	unionRange?: {from: number; to: number};
};

const start = ["select", "set", "show", "insert into", "update", "delete from", "with", "explain", "use", "create", "alter", "drop", "describe", "truncate table", "begin", "commit", "rollback", "start transaction", "replace into", "call", "grant", "revoke", "rename table", "analyze table", "optimize table"];
const joins = ["left join", "join", "inner join", "right join", "cross join"];
const order = ["order by", "limit"];
const group = ["group by", ...order];
const predicates = ["like", "in", "is null", "is not null", "between", "not in", "not like", "regexp", "=", "<>", ">", "<", ">=", "<="];
const clauses = new Set("select from join straight_join on where group having order limit offset update set into values returning using".split(" "));
const keyword = (...keywords: string[]): Context => ({kind: "keyword", keywords});
const unions = ["union", "union all"];

function canAppendUnion(after: string) {
	const tail = after.trimStart();
	if (!tail || tail.startsWith(";") || /^select\b/i.test(tail)) return true;
	if (!/^(?:\(|\/\*|--|#)/.test(tail)) return false;
	const next = mysqlTokens(tail, 0)?.[0];
	return !next || next.key === ";" || next.key === "select" || startsQuery(next.children);
}

// Parentheses enclosing function arguments are expression contexts. Closed groups
// act as a single operand, so clauses from nested SELECTs cannot affect the parent.
export function mysqlContext(before: string, after: string): Context {
	const top = mysqlTokens(before) ?? [];
	let tokens = top;
	let parent = "";
	while (tokens.at(-1)?.children && tokens.at(-1)!.to > before.length) {
		parent = tokens.at(-2)?.key ?? "";
		tokens = tokens.at(-1)!.children!;
	}
	const words = tokens.map(t => t.key);
	const last = words.at(-1) ?? "";
	const commands = top.filter(t => ["insert", "replace", "update", "select", "delete"].includes(t.key));
	const command = commands[0]?.key;
	const clauseIndex = words.findLastIndex(w => clauses.has(w));
	const clause = words[clauseIndex];
	const expr = (...keywords: string[]): Context => {
		const outerClause = top.findLast(t => clauses.has(t.key))?.key;
		const functions = ["select", "order"].includes(outerClause ?? "") ? "all" : outerClause === "having" ? "aggregate" : "scalar";
		return {kind: "expression", keywords, functions};
	};
	const inserting = command === "insert" || command === "replace";
	const tablePosition = (i: number) => ["from", "join", "straight_join", "update", "into", "table", "describe"].includes(words[i])
		|| (words[i] === "," && ["from", "update", "join"].includes(clause));
	if (last === ".") {
		const qualifier = tokens.at(-2);
		if (tablePosition(tokens.length - 3)) return {kind: "table", catalog: qualifier?.name};
		return {kind: "qualified", qualifier, catalog: words.at(-3) === "." ? tokens.at(-4)?.name : undefined};
	}
	if (tokens !== top) {
		if (parent === "using") return {kind: "using"};
		if (inserting && top.at(-1)?.children === tokens && !top.some(t => ["values", "select", "set"].includes(t.key))) {
			return {kind: "column", unqualified: true};
		}
		if (!last && parent === "count") return expr("*", "distinct");
		if (last && !["and", "or", "not", "distinct", ",", "when", "then", "else"].includes(last) && !/^[=<>!+*/%|-]+$/.test(last)) {
			return keyword(...predicates, "and", "or");
		}
		return expr("null", "case", "select");
	}
	if (!words.length) return {kind: "statement", keywords: start};
	if (top.length === 1 && startsQuery(top[0].children)) {
		return keyword(...(canAppendUnion(after) ? unions : []), ...order);
	}
	if (last === "union") return keyword("all", "distinct", "select");
	if (words.at(-2) === "union" && (last === "all" || last === "distinct")) return keyword("select");
	if (last === "desc" && words.length === 1) return {kind: "table"};
	if (last === "use" || last === "database") return {kind: "database"};
	if (last === "show") return keyword("tables", "databases", "create table", "columns from", "index from", "variables", "status", "processlist");
	if (last === "explain") return keyword("select", "update", "delete", "insert");
	if (last === "delete") return keyword("from");
	if (last === "insert" || last === "replace") return keyword("into");
	if (last === "create" || last === "drop" || last === "alter") return keyword("table", "database", "view", "index");
	if (tablePosition(words.length - 1)) return {kind: "table"};
	if (last === "order" || last === "group") return keyword("by");
	if (["left", "right", "inner", "cross", "outer", "natural"].includes(last)) return keyword("join");
	if (last === "is") return keyword("null", "not null", "true", "false");
	if (last === "as") return keyword();
	const union = command === "select" && commands.length === 1 && canAppendUnion(after) ? unions : [];
	// An individual SELECT with ORDER BY or LIMIT must be parenthesized
	// when another arm is appended. Other choices leave the query alone.
	const orderedTail = (...keywords: string[]): Context => {
		if (!union.length) return keyword(...keywords);
		return {...keyword(...keywords, ...union), unionRange: {from: commands[0].from, to: top.at(-1)!.to}};
	};
	if (clause === "using") return keyword("where", ...joins, ...group, ...union);
	if (clause === "into" && inserting) return keyword("values", "select", "set");
	if (clause === "update") return keyword("set", ...joins);
	if (clause === "from" || clause === "join" || clause === "straight_join") {
		const tail = command === "update" ? ["set"] : ["where", ...joins, ...group, ...union];
		return clause === "from" ? keyword(...tail) : keyword("on", "using", ...tail);
	}
	if (clause === "limit") {
		if (last === "limit" || last === ",") return keyword();
		return words.at(-2) === "," ? orderedTail() : orderedTail("offset");
	}
	if (clause === "offset") return last !== "offset" && words.includes("limit") ? orderedTail() : keyword();
	if (clause === "set" && (last === "set" || last === ",")) return {kind: "column"};
	if (last === "select") return expr("distinct", "case", "null", "*");
	if (["where", "having", "on", "and", "or", "when"].includes(last)) return expr("exists", "not", "case");
	if (last === "not") return ["where", "and", "or", "on"].includes(words.at(-2) ?? "") ? expr("exists") : keyword("in", "like", "between", "regexp");
	if (["by", ",", "distinct", "all", "between", "like", "then", "else", "case", "in"].includes(last)
		|| (/^[=<>!+*/%|-]+$/.test(last) && !(last === "*" && ["select", ",", "."].includes(words.at(-2)!)))) {
		return expr("case", "null", "true", "false");
	}
	if (clause === "select") return keyword(...(/^\s*from\b/i.test(after) ? [] : ["from"]), "as", "case", ...union);
	if (clause === "order") return ["asc", "desc"].includes(last) ? orderedTail("limit") : orderedTail("desc", "asc", "limit");
	if (clause === "group") return keyword("having", ...order, ...union);
	if (clause === "set") return keyword("=", "where", ...order);
	if (["where", "having", "on"].includes(clause)) {
		const boundary = words.findLastIndex(w => w === "and" || w === "or");
		const condition = words.slice(Math.max(clauseIndex, boundary) + 1);
		const compared = condition.some(w => /[=<>!]/.test(w) || ["like", "in", "is", "between", "regexp", "exists"].includes(w));
		const tail = clause === "on" ? command === "update" ? ["set", "where"] : ["where", ...joins, ...group]
			: clause === "having" || command !== "select" ? order : group;
		if (compared && condition.includes("between")) return keyword("and");
		return keyword(...(compared ? [] : predicates), "and", "or", ...tail, ...union);
	}
	return {kind: "statement", keywords: start};
}
