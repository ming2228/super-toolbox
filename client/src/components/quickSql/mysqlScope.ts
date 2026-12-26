import {MySQL} from "@codemirror/lang-sql";

export type Catalogs = Map<string, Map<string, string[]>>;
type Source = {name: string; alias: string; columns: string[]; database?: string};
type Scope = {aliases: string[]; catalogsUsed: Set<string>; sources: Source[]; ctes: Map<string, string[]>; before: string; after: string};
export type Token = {key: string; name?: string; from: number; to: number; children?: Token[]};

const reserved = new Set((
	"select distinct all as from join straight_join left right inner outer cross natural full on using " +
	"where group order having limit offset union intersect except for lock window set values value " +
	"into insert update delete replace returning with use force ignore index partition by and or end"
).split(" "));

// Keep ordinary parentheses (functions, conditions, column lists) opaque to clause matching.
export function mysqlTokens(sql: string, pos = sql.length) {
	const root: Token[] = [];
	const stack = [root];
	let hidden = false;
	MySQL.language.parser.parse(sql).iterate({
		enter({name, from, to}) {
			if (from === to || ["Script", "Statement", "CompositeIdentifier", "Parens"].includes(name)) return;
			const text = sql.slice(from, to);
			const comment = name.endsWith("Comment");
			if (comment || name === "String") {
				const closed = name === "BlockComment" ? text.endsWith("*/")
					: name === "String" && text.length > 1 && text.endsWith(text[0]);
				if (from < pos && (pos < to || (pos === to && !closed))) hidden = true;
				if (comment) return;
			}
			const list = stack.at(-1)!;
			if (text === "(") {
				const children: Token[] = [];
				list.push({key: "(", from, to: sql.length + 1, children});
				stack.push(children);
			} else if (text === ")" && stack.length > 1) {
				stack.pop();
				stack.at(-1)!.at(-1)!.to = to;
			} else if (name === "QuotedIdentifier") {
				const identifier = text.slice(1, text.endsWith("`") ? -1 : undefined).replaceAll("``", "`");
				list.push({key: "", name: identifier, from, to});
			} else {
				const key = text.toLowerCase();
				// Treat a manually unquoted table or alias as a name. A gap after a dot
				// can be the missing completion text in "select u.| from users u".
				const prev = list.at(-1);
				const reservedName = reserved.has(key) && key !== "select" && prev &&
					(["from", "join", "straight_join", "into", "as"].includes(prev.key) || (prev.key === "." && prev.to === from));
				const identifier = /^[\w$\u0080-\uffff]+$/.test(text) && name !== "Number" && (!reserved.has(key) || reservedName);
				list.push({key: reservedName ? "" : key, name: identifier ? text : undefined, from, to});
			}
		}
	});
	return hidden ? null : root;
}

function lookup<T>(map: Map<string, T> | undefined, key: string) {
	if (!map || map.has(key)) return map?.get(key);
	const lower = key.toLowerCase();
	for (const [name, value] of map) if (name.toLowerCase() === lower) return value;
}

function outputColumns(tokens: Token[], sources: Source[], aliasesOnly = false) {
	const columns = new Set<string>();
	let start = tokens.findIndex(t => t.key === "select") + 1;
	if (!start) return [];
	if (["all", "distinct"].includes(tokens[start]?.key)) start++;
	for (let i = start; i <= tokens.length; i++) {
		const key = tokens[i]?.key;
		if (i < tokens.length && key !== "," && key !== "from") continue;
		const last = tokens[i - 1];
		const prev = tokens[i - 2];
		if (!aliasesOnly && last?.key === "*" && (i === start + 1 || prev?.key === ".")) {
			const qualifier = prev.key === "." ? tokens[i - 3]?.name?.toLowerCase() : undefined;
			for (const source of sources) {
				if (!qualifier || (source.alias || source.name).toLowerCase() === qualifier) {
					for (const column of source.columns) columns.add(column);
				}
			}
		} else if (last?.name && ((!aliasesOnly && (i === start + 1 || prev.key === ".")) || (i > start + 1 && prev.key === "as")
			|| (i > start + 1 && prev.key !== "." && prev.to < last.from && !/^[+*/%<>=|-]+$/.test(prev.key)))) {
			columns.add(last.name);
		}
		if (key === "from") break;
		start = i + 1;
	}
	return [...columns];
}

function contains(token: Token, pos: number) {
	return token.from < pos && pos < token.to;
}

// A query can start with a parenthesized arm, e.g. ((SELECT 1) UNION SELECT 2).
export function startsQuery(tokens?: Token[]): boolean {
	while (tokens?.[0]?.children && (tokens.length === 1 || ["union", "except", "intersect", "order", "limit"].includes(tokens[1].key))) {
		tokens = tokens[0].children;
	}
	return ["select", "with"].includes(tokens?.[0]?.key ?? "");
}

function nestedQuery(tokens: Token[], pos: number): Token | undefined {
	let group = tokens.find(t => t.children && contains(t, pos));
	while (group?.children) {
		if (startsQuery(group.children)) return group;
		group = group.children.find(t => t.children && contains(t, pos));
	}
}

export function mysqlScope(sql: string, pos: number, catalogs: Catalogs, database: string): Scope | null {
	const root = mysqlTokens(sql, pos);
	if (!root) return null;
	const catalogsUsed = new Set<string>();

	function query(tokens: Token[], from: number, to: number, inherited: Map<string, string[]>, depth: number): Scope {
		const ctes = new Map(inherited);
		const sources: Source[] = [];
		let aliases: string[] = [];
		const scope = () => ({aliases, catalogsUsed, sources, ctes, before: sql.slice(from, pos), after: sql.slice(pos, to)});
		if (depth > 64) return scope();
		const child = (group: Token) => query(group.children!, group.from + 1, group.to - 1, ctes, depth + 1);
		let start = 0;
		if (tokens[0]?.key === "with") {
			const recursive = tokens[1]?.key === "recursive";
			start = recursive ? 2 : 1;
			while (tokens[start]?.name) {
				const name = tokens[start++].name!;
				const fields = tokens[start]?.children;
				if (fields) start++;
				if (tokens[start]?.key !== "as" || !tokens[start + 1]?.children) break;
				const group = tokens[start + 1];
				const columns = fields?.flatMap(t => t.name ?? []);
				if (recursive) ctes.set(name, columns ?? []);
				if (contains(group, pos)) return child(group);
				ctes.set(name, columns ?? outputColumns(group.children!, child(group).sources));
				start += 2;
				if (tokens[start]?.key !== ",") break;
				start++;
			}
			// Keep the WITH list outside edits to the main query. This also
			// lets a parenthesized first arm stand on its own for completion.
			const first = tokens[start];
			if (first && first.from < pos && (first.key === "select" || first.children)) from = first.from;
		}

		// INSERT ... SELECT has separate target and input columns.
		let end = tokens.length;
		if (["insert", "replace"].includes(tokens[start]?.key)) {
			const select = tokens.findIndex((t, i) => i > start && t.key === "select");
			if (select >= 0) {
				if (pos >= tokens[select].from) {
					start = select;
					from = tokens[start].from;
				} else {
					end = select;
					to = tokens[end].from;
				}
			}
		}
		// A derived table exports its first SELECT's column names. At the cursor use only the active arm.
		for (let i = start; i < end; i++) {
			const token = tokens[i];
			if (!["union", "except", "intersect"].includes(token.key)) continue;
			if (pos < from || pos > to || pos < token.to) {
				end = i;
				// Keep the following operator visible to keyword completion so
				// it won't suggest inserting a second UNION before it.
				to = token.to;
				break;
			}
			start = i + 1;
			from = token.to;
			if (["all", "distinct"].includes(tokens[start]?.key)) from = tokens[start++].to;
			// Keep UNION in the completion context until the next query begins.
			// Table and column lookup still uses only the new arm.
			if (token.key === "union" && (tokens[start]?.from ?? to) >= pos) from = token.from;
		}
		const body = tokens.slice(start, end);
		const command = body[0]?.key;
		const clause = body.findLast(t => t.from < pos && ["select", "on", "using", "where", "group", "having", "order", "limit"].includes(t.key))?.key;
		if (["group", "having", "order"].includes(clause ?? "")) aliases = outputColumns(body, sources, true);
		let inTables = false;
		for (let i = 0; i < body.length; i++) {
			const key = body[i].key;
			if (["where", "set", "group", "order", "having", "limit", "values", "window", "select"].includes(key)) {
				inTables = false;
			}
			const insert = key === "into" && ["insert", "replace"].includes(command);
			if (!(key === "from" || (i === 0 && key === "update") || insert
				|| (inTables && [",", "join", "straight_join"].includes(key)))) continue;
			if (body[i].from > pos && (clause === "on" || clause === "using")) break;
			inTables = !insert;
			let j = i + 1;
			if (key === "update") while (["low_priority", "ignore"].includes(body[j]?.key)) j++;
			const table = body[j];
			if (!table) continue;
			let db: string | undefined;
			let name = table.name;
			if (name && body[j + 1]?.key === ".") {
				db = name;
				j += 2;
				name = body[j]?.name;
			}
			if (body[j + 1]?.key === "as") j++;
			const alias = body[j + 1]?.name ?? "";
			if (table.children) {
				if (contains(table, pos)) return child(table);
				if (alias) sources.push({name: alias, alias, columns: outputColumns(table.children, child(table).sources)});
			} else if (name) {
				const projected = db ? undefined : lookup(ctes, name);
				if (!projected) catalogsUsed.add(db ?? database);
				const columns = projected ?? lookup(lookup(catalogs, db ?? database), name) ?? [];
				sources.push({name, alias, columns, ...(db && {database: db})});
			}
		}
		const nested = nestedQuery(body, pos);
		if (!nested) return scope();
		const inner = child(nested);
		const local = new Set(inner.sources.map(s => (s.alias || s.name).toLowerCase()));
		inner.sources.push(...sources.filter(s => !local.has((s.alias || s.name).toLowerCase())));
		return inner;
	}
	return query(root, 0, sql.length, new Map(), 0);
}
