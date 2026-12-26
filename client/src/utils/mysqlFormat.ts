import {mysql, type DialectOptions} from "sql-formatter";
import {isMysqlKeyword, quoteMysqlIdentifier} from "./mysqlIdentifier.ts";

type PostProcess = NonNullable<DialectOptions["tokenizerOptions"]["postProcess"]>;
type Token = Parameters<PostProcess>[0][number];

const literals = new Set((
	"null true false unknown default current_date current_time current_timestamp current_user current_role " +
	"localtime localtimestamp utc_date utc_time utc_timestamp"
).split(" "));
const modifiers = new Set((
	"all distinct distinctrow high_priority straight_join sql_small_result sql_big_result sql_buffer_result " +
	"sql_cache sql_no_cache sql_calc_found_rows"
).split(" "));
const operands = new Set([
	"where", "on", "having", "and", "or", "xor", "when", "then", "else", "case", "not", "like", "regexp", "rlike", "between",
	"div", "mod", "by", "group by", "order by", "partition by", "on duplicate key update"
]);
const tableStart = /^(?:from|delete\b.* from|update(?: low_priority)?(?: ignore)?|(?:insert|replace)\b.*|(?:.* )?table(?: if (?:not )?exists)?|references|describe)$/;
const aliasBoundary = new Set([",", ")", ";", "from", "where", "on", "using", "order by", "group by", "limit", "set"]);
const syntax = new Set("case when end exists not interval binary select with from where as for update".split(" "));
const intervalUnit = /^(?:day|hour|minute|second|month|year|week|quarter|microsecond)(?:_\w+)?$/;

// sql-formatter already separates literals, variables, comments, quoted names and
// multi-word clauses. Reclassify only unquoted names before it uppercases keywords.
const quoteIdentifiers: PostProcess = input => {
	const tokens = mysql.tokenizerOptions.postProcess?.(input) ?? input;
	const code = tokens.filter(t => !t.type.endsWith("COMMENT"));
	const words = code.map(t => t.text.toLowerCase());
	const sourceStart = (i: number) => code[i]?.type === "RESERVED_JOIN" || tableStart.test(words[i]);
	const scopes = [{clause: "", parent: ""}];
	function isName(i: number) {
		const scope = scopes.at(-1)!;
		const word = words[i];
		const prev = words[i - 1];
		const next = words[i + 1];
		if (next === "." || prev === ".") return next !== "(";
		if (prev === "as") return scope.clause === "select" || scope.clause === "from";
		if (["date", "time", "timestamp"].includes(word) && code[i + 1]?.type === "STRING") return false;
		// FROM inside EXTRACT, TRIM and SUBSTRING introduces an expression.
		if (prev === "from" && ["extract", "trim", "substring", "substr"].includes(scope.parent) && literals.has(word)) return false;
		if (sourceStart(i - 1)) return !["dual", "lateral"].includes(word) &&
			(next !== "(" || /^(?:insert|replace|create .*table|references)/.test(prev));
		if (["with", "with recursive"].includes(scope.clause) && (prev === scope.clause || prev === ",") && ["as", "("].includes(next)) return true;
		if (next === "(" || syntax.has(word) || literals.has(word) || modifiers.has(word)) return false;
		if (prev === "not" && ["like", "regexp", "rlike", "between", "in"].includes(word)) return false;
		if (word === "current" && next === "row") return false;
		if (prev === "(" && ["extract", "timestampdiff", "timestampadd"].includes(scope.parent)) return false;
		if (scope.parent === "trim" && ["leading", "trailing", "both"].includes(word)) return false;
		if (prev === "," && scope.parent === "convert") return false;
		if (scope.parent === "definition" && ["primary", "foreign", "unique", "constraint", "fulltext", "spatial", "index", "key"].includes(word)) return false;
		if (scope.clause === "from" && ["left", "right", "inner", "outer", "natural", "cross"].includes(word)
			&& code[i + 1]?.type === "RESERVED_JOIN") return false;
		// Implicit aliases can only end a projection or a table reference.
		if (!next || aliasBoundary.has(next) || ["RESERVED_JOIN", "RESERVED_SET_OPERATION"].includes(code[i + 1]?.type)) {
			if (scope.clause === "select" && !intervalUnit.test(word)) return true;
			if (scope.clause === "from" && (sourceStart(i - 2) || [".", ","].includes(words[i - 2]) || prev === ")")) return true;
		}
		if ((!scope.clause && scopes.length === 1) || scope.clause === "create resource group") return false;
		if (prev === "*") return code[i - 2]?.type !== "RESERVED_SELECT" && ![".", ","].includes(words[i - 2]);
		return code[i - 1]?.type === "RESERVED_SELECT" || code[i - 1]?.type === "OPERATOR"
			|| ["(", ",", "set"].includes(prev) || operands.has(prev) || modifiers.has(prev);
	}
	for (let i = 0; i < code.length; i++) {
		const token = code[i];
		const word = words[i];
		const prev = words[i - 1];
		const scope = scopes.at(-1)!;
		if (word === "(") {
			scopes.push({clause: "", parent: scope.clause === "create table" ? "definition" : prev});
			continue;
		}
		if (word === ")") {
			if (scopes.length > 1) scopes.pop();
			continue;
		}
		if (word === ";") scope.clause = "";
		if (isMysqlKeyword(word) && isName(i)) {
			token.raw = token.text = quoteMysqlIdentifier(token.raw);
			token.type = "QUOTED_IDENTIFIER" as Token["type"];
			words[i] = "";
		} else if (token.type === "RESERVED_SELECT") scope.clause = "select";
		else if (/^create .*table\b/.test(word)) scope.clause = "create table";
		else if (sourceStart(i)) scope.clause = "from";
		else if ((token.type === "RESERVED_CLAUSE" && (word !== "set" || scope.clause)) || word === "on") scope.clause = word;
	}
	return tokens;
};

export const mysqlFormatDialect: DialectOptions = {
	...mysql,
	tokenizerOptions: {
		...mysql.tokenizerOptions,
		paramTypes: {...mysql.tokenizerOptions.paramTypes, named: [":"], custom: [{regex: "\\$\\{[^}]+\\}"}]},
		postProcess: quoteIdentifiers
	}
};
