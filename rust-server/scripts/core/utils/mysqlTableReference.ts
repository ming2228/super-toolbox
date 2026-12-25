import {MySqlParser, type ProgramContext} from "dt-sql-parser/dist/lib/mysql/MySqlParser.js";
import type {DatabaseSqlAliasKind} from "../../../../shared/databaseManager.js";
import {mysqlEditorParser} from "./mysqlEditorParser.js";
import {mysqlIdentifier, MysqlQueryBatch} from "./mysqlQueryBatch.js";

type Rule = NonNullable<ProgramContext["parent"]>;
const kind = (node: Rule) => MySqlParser.ruleNames[node.ruleIndex];
const children = (node: Rule) => (node.children ?? []).filter((child): child is Rule => "ruleIndex" in child);
const child = (node: Rule, name: string) => children(node).find((item) => kind(item) === name);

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

function cteDefinition(table: Rule, name: string, at: number, ansiQuotes: boolean, fold: boolean) {
	const key = (value: string) => fold ? value.toLowerCase() : value;
	for (let scope = table.parent; scope; scope = scope.parent) {
		const withClause = child(scope, "withClause");
		if (!withClause) continue;
		const recursive = withClause.children?.some((item) => !("ruleIndex" in item) && item.getText().toUpperCase() === "RECURSIVE");
		for (let entry = child(withClause, "commonTableExpressions"); entry; entry = child(entry, "commonTableExpressions")) {
			const body = child(entry, "dmlStatement");
			if (!body?.start || !body.stop || at < body.start.start) break;
			const alias = child(entry, "uid");
			const local = alias && mysqlIdentifier(alias.getText(), ansiQuotes);
			if (local && (recursive || at > body.stop.stop) && key(local) === key(name)) return body;
			if (at <= body.stop.stop) break;
		}
	}
}

function mysqlSyntaxAt(script: string, position: number, sqlMode: string) {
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
			const tree = mysqlEditorParser.parse(sql, () => {invalid = true;});
			if (invalid) return;
			return {tree, at, start, sql, ansiQuotes, noBackslashEscapes: modes.includes("NO_BACKSLASH_ESCAPES")};
		}
	} catch {
		// An incomplete statement has no reliable table reference.
	}
}

export function mysqlTableReference(script: string, position: number, sqlMode = "", caseMode = 0) {
	const syntax = mysqlSyntaxAt(script, position, sqlMode);
	if (!syntax) return;
	const {tree, at, ansiQuotes} = syntax;
	const table = tableAt(tree, at);
	const full = table && child(table, "fullId");
	if (!table || !full) return;
	const parts = nameParts(full, ansiQuotes);
	if (!parts.some(({start, stop}) => at >= start && at <= stop)) return;
	const [first, second, ...other] = parts;
	if (!first || other.length) return;
	if (second) return {database: first.name, table: second.name};
	if (!cteDefinition(table, first.name, at, ansiQuotes, caseMode !== 0)) return {table: first.name};
}

type TableReference = {database?: string; table: string};
type Relation = {name: string; source: Rule; table?: TableReference; aliased?: boolean};
type HoverSpan = {from: number; to: number};
type HoverAlias = {kind: "alias"; aliasKind: DatabaseSqlAliasKind; name: string; sql: string};
export type MysqlHoverReference = HoverSpan & (HoverAlias | {kind: "table"; table: TableReference} |
	{kind: "column"; name: string; tables: TableReference[]; fallbackAlias?: HoverAlias});

const queryScope = new Set(["querySpecification", "singleUpdateStatement", "singleDeleteStatement"]);
const columnRule = new Set(["columnName", "columnNamePath", "fullColumnName", "tableAllColumns"]);

function ancestor(node: Rule, matches: (name: string) => boolean): Rule | undefined {
	for (let parent: Rule | null = node; parent; parent = parent.parent) if (matches(kind(parent)!)) return parent;
}

function nameParts(node: Rule, ansiQuotes: boolean) {
	const parts: {name: string; start: number; stop: number}[] = [];
	for (const item of children(node)) {
		if (!["uid", "dottedId"].includes(kind(item)!)) continue;
		const token = child(item, "uid") ?? item;
		const text = token.getText();
		const name = mysqlIdentifier(text.replace(/^\./, ""), ansiQuotes);
		if (!name || !token.start || !token.stop) return [];
		// A dottedId may contain whitespace or comments between the dot and its identifier.
		parts.push({name, start: text.startsWith(".") ? token.stop.start : token.start.start, stop: token.stop.stop});
	}
	return parts;
}

export function mysqlHoverReference(script: string, position: number, sqlMode = "", caseMode = 0): MysqlHoverReference | undefined {
	const syntax = mysqlSyntaxAt(script, position, sqlMode);
	if (!syntax) return;
	const {tree, at, start, sql, ansiQuotes, noBackslashEscapes} = syntax;
	const points = Array.from(sql);
	const text = (node: Rule) => points.slice(node.start?.start, (node.stop?.stop ?? -1) + 1).join("");
	const span = (first: number, last: number) => {
		const from = start + points.slice(0, first).join("").length;
		return {from, to: from + points.slice(first, last + 1).join("").length};
	};
	const aliasName = (node: Rule) => {
		const value = node.getText();
		const quoted = /^(['"])(.*)\1$/s.exec(value);
		if (!quoted) return mysqlIdentifier(value, ansiQuotes);
		const [, quote, body] = quoted;
		const name = body!.replaceAll(quote! + quote, quote!);
		return noBackslashEscapes ? name : name.replace(/\\(['"\\])/g, "$1");
	};
	const tableKey = (value: string) => caseMode ? value.toLowerCase() : value;
	const usableTable = (table: Rule) => {
		const full = child(table, "fullId");
		if (!full) return;
		const [first, second, ...other] = nameParts(full, ansiQuotes);
		if (!first || other.length) return;
		return second ? {database: first.name, table: second.name} : {table: first.name};
	};
	const sourceFor = (node: Rule): Relation | undefined => {
		const alias = child(node, "uid");
		const tableNode = child(node, "tableName");
		const table = tableNode && usableTable(tableNode);
		const name = alias ? aliasName(alias) : table?.table;
		if (!name) return;
		if (!table || !tableNode) return {name, source: child(node, "atomSubQueryTableSource") ?? node};
		const cte = !table.database && cteDefinition(tableNode, table.table, tableNode.start!.start, ansiQuotes, Boolean(caseMode));
		return cte ? {name, source: cte} : {name, source: tableNode, table, aliased: Boolean(alias)};
	};
	const scopeSources = (scope: Rule): Relation[] => {
		const sources: Relation[] = [];
		const collect = (node: Rule) => {
			if (kind(node) === "tableSourceItem") {
				const relation = sourceFor(node);
				if (relation) sources.push(relation);
			}
			for (const item of children(node)) if (["tableSources", "tableSource", "tableSourceItem", "joinPart"].includes(kind(item)!)) collect(item);
		};
		const from = child(scope, "fromClause");
		if (from) collect(from);
		else if (kind(scope) !== "querySpecification") {
			const relation = sourceFor(scope);
			if (relation) sources.push(relation);
		}
		return sources;
	};
	let node: Rule = tree;
	for (let next = children(node).find((item) => contains(item, at)); next; next = children(node).find((item) => contains(item, at))) node = next;
	const tableName = ancestor(node, (name) => name === "tableName");
	if (tableName) {
		const table = usableTable(tableName);
		const full = child(tableName, "fullId");
		const part = full && nameParts(full, ansiQuotes).find(({start, stop}) => at >= start && at <= stop);
		if (!table || !part) return;
		const range = span(part.start, part.stop);
		const cte = !table.database && cteDefinition(tableName, table.table, at, ansiQuotes, Boolean(caseMode));
		return cte ? {...range, kind: "alias", aliasKind: "cte", name: table.table, sql: text(cte)} : {...range, kind: "table", table};
	}
	const owner = ancestor(node, (name) => ["tableSourceItem", "selectElement", "commonTableExpressions", "singleUpdateStatement", "singleDeleteStatement"].includes(name));
	const declared = owner && child(owner, "uid");
	if (declared && contains(declared, at)) {
		const name = aliasName(declared);
		const ownerKind = kind(owner);
		const source = ownerKind === "selectElement" ? children(owner).find((item) => item !== declared)
			: ownerKind === "commonTableExpressions" ? child(owner, "dmlStatement") : sourceFor(owner)?.source;
		if (name && source) return {...span(declared.start!.start, declared.stop!.stop), kind: "alias", name, sql: text(source),
			aliasKind: ownerKind === "selectElement" ? "column" : ownerKind === "commonTableExpressions" ? "cte" : "table"};
	}
	const field = ancestor(node, (name) => columnRule.has(name));
	const scope = field && ancestor(field, (name) => queryScope.has(name));
	if (!field || !scope) return;
	const wildcard = kind(field) === "tableAllColumns";
	const parts = nameParts(wildcard ? child(field, "fullId") ?? field : field, ansiQuotes);
	const index = parts.findIndex(({start, stop}) => at >= start && at <= stop);
	const part = parts[index];
	if (!part || parts.length > (wildcard ? 2 : 3)) return;
	const range = span(part.start, part.stop);
	const qualified = parts.length > 1 || wildcard;
	if (qualified) {
		const [db, qualifier] = parts.length === (wildcard ? 2 : 3) ? parts : [undefined, parts[0]];
		if (!qualifier) return;
		for (let current: Rule | undefined = scope; current; current = current.parent ? ancestor(current.parent, (name) => queryScope.has(name)) : undefined) {
			const matches = scopeSources(current).filter(({name, table}) => tableKey(name) === tableKey(qualifier.name) &&
				(!db || (table && (table.database === undefined || tableKey(table.database) === tableKey(db.name)))));
			if (!matches.length) continue;
			if (matches.length !== 1) return;
			const {source, table, name, aliased} = matches[0]!;
			const target = table && (db ? {...table, database: db.name} : table);
			if (wildcard || index < parts.length - 1) {
				return target && !aliased ? {...range, kind: "table", table: target}
					: {...range, kind: "alias", aliasKind: "table", name, sql: text(source)};
			}
			return target ? {...range, kind: "column", name: part.name, tables: [target]}
				: {...range, kind: "alias", aliasKind: "derivedColumn", name: part.name, sql: text(source)};
		}
		return;
	}
	let fallbackAlias: HoverAlias | undefined;
	const clause = ancestor(field, (name) => queryScope.has(name) || ["orderByClause", "groupByClause", "havingClause"].includes(name));
	if (clause && !queryScope.has(kind(clause)!)) {
		const elements = child(scope, "selectElements");
		const matches = elements && children(elements).filter((item) => {
			const alias = kind(item) === "selectElement" && child(item, "uid");
			return alias && aliasName(alias)?.toLowerCase() === part.name.toLowerCase();
		});
		if (matches?.length === 1) {
			fallbackAlias = {kind: "alias", aliasKind: "column", name: part.name, sql: text(children(matches[0]!)[0]!)};
			if (kind(clause) === "orderByClause") return {...range, ...fallbackAlias};
		}
		if (matches && matches.length > 1) return;
	}
	const tables = scopeSources(scope).map(({table}) => table);
	if (!tables.length && fallbackAlias) return {...range, ...fallbackAlias};
	if (tables.length && tables.every((table): table is TableReference => Boolean(table))) {
		return {...range, kind: "column", name: part.name, tables, ...(fallbackAlias && {fallbackAlias})};
	}
}

export function mysqlColumnDefinition(sql: string, name: string): string | undefined {
	let invalid = false;
	try {
		const tree = mysqlEditorParser.parse(sql, () => {invalid = true;});
		if (invalid) return;
		const findColumn = (node: Rule): Rule | undefined => {
			if (kind(node) === "createDefinition") {
				const column = child(node, "columnNameCreate");
				return column && mysqlIdentifier(column.getText(), false)?.toLowerCase() === name.toLowerCase() ? node : undefined;
			}
			for (const item of children(node)) {
				const found = findColumn(item);
				if (found) return found;
			}
		};
		const column = findColumn(tree);
		if (column?.start && column.stop) return Array.from(sql).slice(column.start.start, column.stop.stop + 1).join("");
	} catch {
		// The column metadata can still be displayed when this server's DDL syntax is unfamiliar.
	}
}
