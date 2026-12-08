import {MySQL} from "dt-sql-parser/dist/parser/mysql/index.js";
import {MySqlParser, type ProgramContext} from "dt-sql-parser/dist/lib/mysql/MySqlParser.js";
import {MysqlQueryBatch} from "./mysqlQueryBatch.js";

type Rule = NonNullable<ProgramContext["parent"]>;
const parser = new MySQL();
const kind = (node: Rule) => MySqlParser.ruleNames[node.ruleIndex];
const children = (node: Rule) => (node.children ?? []).filter((child): child is Rule => "ruleIndex" in child);
const child = (node: Rule, name: string) => children(node).find((item) => kind(item) === name);

function identifier(text: string, ansiQuotes: boolean) {
	if (/^`(?:``|[^`])+`$/.test(text)) return text.slice(1, -1).replaceAll("``", "`");
	if (ansiQuotes && /^"(?:""|[^"])+"$/.test(text)) return text.slice(1, -1).replaceAll('""', '"');
	if (/^[\w$\u0080-\uffff]+$/.test(text)) return text;
}

function contains(node: Rule, at: number) {
	return node.start && node.stop && node.start.start <= at && node.stop.stop >= at;
}

function tableAt(node: Rule, at: number): Rule | undefined {
	if (!contains(node, at)) return;
	if (kind(node) === "tableName" && node.parent && ["tableSourceItem", "tableStatement"].includes(kind(node.parent)!)) return node;
	for (const item of children(node)) {
		const table = tableAt(item, at);
		if (table) return table;
	}
}

function isCte(table: Rule, name: string, at: number, ansiQuotes: boolean, fold: boolean) {
	const key = (value: string) => fold ? value.toLowerCase() : value;
	for (let scope = table.parent; scope; scope = scope.parent) {
		const withClause = child(scope, "withClause");
		if (!withClause) continue;
		const recursive = withClause.children?.some((item) => !("ruleIndex" in item) && item.getText().toUpperCase() === "RECURSIVE");
		for (let entry = child(withClause, "commonTableExpressions"); entry; entry = child(entry, "commonTableExpressions")) {
			const body = child(entry, "dmlStatement");
			if (!body?.start || !body.stop || at < body.start.start) break;
			const alias = child(entry, "uid");
			const local = alias && identifier(alias.getText(), ansiQuotes);
			if (local && (recursive || at > body.stop.stop) && key(local) === key(name)) return true;
			if (at <= body.stop.stop) break;
		}
	}
	return false;
}

export function mysqlTableReference(script: string, position: number, sqlMode = "", caseMode = 0) {
	const modes = sqlMode.split(",");
	const ansiQuotes = modes.includes("ANSI_QUOTES");
	const batch = new MysqlQueryBatch(script, {limitResults: false});
	try {
		for (let statement = batch.next(modes.includes("NO_BACKSLASH_ESCAPES"), ansiQuotes); statement;
			statement = batch.next(modes.includes("NO_BACKSLASH_ESCAPES"), ansiQuotes)) {
			const {sql, start} = statement;
			if (position < start) return;
			if (position >= start + sql.length) continue;
			// ANTLR positions are Unicode code points and the editor uses UTF-16.
			const at = Array.from(script.slice(start, position)).length;
			let invalid = false;
			const tree = parser.parse(sql, () => {invalid = true;});
			const table = invalid ? undefined : tableAt(tree, at);
			if (!table) return;
			const full = child(table, "fullId");
			if (!full) return;
			const parts = children(full);
			if (!parts.some((part) => contains(child(part, "uid") ?? part, at))) return;
			const names = parts.map((part) => identifier(part.getText().replace(/^\./, ""), ansiQuotes));
			if (names.length === 2 && names[0] && names[1]) return {database: names[0], table: names[1]};
			if (names.length === 1 && names[0] && !isCte(table, names[0], at, ansiQuotes, caseMode !== 0)) return {table: names[0]};
			return;
		}
	} catch {
		// An incomplete statement has no reliable table reference.
	}
}
