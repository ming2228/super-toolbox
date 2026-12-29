import type manager from "../../http/databaseManager.ts";
import {sessionKey} from "../../http/serviceContext.ts";
import {readCredential} from "../../http/sessionStore.ts";
import {isMysqlKeyword} from "../../utils/mysqlIdentifier.ts";
import type {DatabaseDdlReference, DatabaseDdlReferenceResult, DatabaseSqlHover} from "../../../../shared/databaseManager.ts";
import {mysqlTokens, type Token} from "./mysqlScope.ts";

type Manager = Pick<typeof manager, "sqlHover" | "columnDdl" | "ddlDefinition">;
type Relation = {database?: string; table: string; alias?: Token; sql: string};
type Lookup = {source: boolean; database: string; table: string; column?: string; from: number; to: number};

// The editor can resolve direct columns, table names and aliases without sending
// literals or the whole document. Leave complex scopes and SQL modes to MySQL's
// existing hover resolver. This recognition is never used to authorize a query.
const column = "(?:i \\. )?i ";
const projection = "(?:i \\. )?(?:i |\\* )";
const table = "(?:i \\. )?i (?:(?:as )?i )?";
const join = `(?:(?:left |right )(?:outer )?|inner )?join ${table}on ${column}= ${column}`;
const condition = `${column}(?:= |<> |!= |>= |<= |< |> |like )v `;
const order = `${column}(?:asc |desc )?`;
const singleSelect = new RegExp(`^select ${projection}(?:, ${projection})*from ${table}(?:${join})*` +
	`(?:where ${condition}(?:(?:and |or )${condition})*)?(?:order by ${order}(?:, ${order})*)?(?:; )?$`);

function symbol(token: Token, sql: string) {
	const {key, name, to} = token;
	if (name && name.length <= 64) {
		if (!key && sql[to - 1] === "`") return "i";
		if (key && (key === "type" || !isMysqlKeyword(key)) && /^[a-z_$\u0080-\uffff]/i.test(name)) return "i";
	}
	if (/^(?:[0-9]+|'[^'\\]*')$/s.test(key)) return "v";
	// Only fixed grammar symbols may pass through verbatim.
	return /^(?:select|from|as|left|right|inner|outer|join|on|where|and|or|like|order|by|asc|desc|[.,;*=<>]|<>|!=|>=|<=)$/.test(key) ? key : "?";
}

function resolve({sql, position, database}: DatabaseDdlReference): Lookup | DatabaseSqlHover | null | undefined {
	if (sql.length > 32_768 || /[\\"]|\/\*!|``/.test(sql)) return;
	// Keep string tokens visible to the recognizer so hovering a literal can
	// return no result locally, instead of sending it to the service.
	const tokens = mysqlTokens(sql, -1);
	if (!tokens?.length || tokens.some(t => t.children)) return;
	const keys = tokens.map(t => symbol(t, sql));
	if (!singleSelect.test(keys.join(" ") + " ")) return;
	const at = tokens.findIndex(t => t.from <= position && t.to > position);
	if (at < 0 || keys[at] !== "i") return null;
	const {from, to} = tokens[at];
	const relations: Relation[] = [];
	let selected: Relation | undefined;
	for (let i = 0; i < tokens.length; i++) {
		if (keys[i] !== "from" && keys[i] !== "join") continue;
		const first = i + 1;
		const last = keys[first + 1] === "." ? first + 2 : first;
		const after = last + (keys[last + 1] === "as" ? 2 : 1);
		const relation = {
			database: last === first ? database : tokens[first].name,
			table: tokens[last].name!,
			alias: keys[after] === "i" ? tokens[after] : undefined,
			sql: sql.slice(tokens[first].from, tokens[last].to)
		};
		relations.push(relation);
		if (at === first || at === last || relation.alias === tokens[at]) selected = relation;
	}
	const source = selected !== undefined;
	const qualifier = keys[at + 1] === "." ? tokens[at].name : keys[at - 1] === "." ? tokens[at - 2].name : undefined;
	if (!selected) {
		const matches = qualifier ? relations.filter(r => (r.alias?.name ?? r.table).toLowerCase() === qualifier.toLowerCase()) : relations;
		if (matches.length !== 1) return;
		selected = matches[0];
		// Case-insensitive identifier matching depends on the remote server.
		if (qualifier && qualifier !== (selected.alias?.name ?? selected.table)) return;
	}
	const {alias, table, database: db} = selected;
	if (alias && (alias === tokens[at] || (!source && keys[at + 1] === "."))) {
		return {from, to, kind: "alias", name: alias.name!, aliasKind: "table", sql: selected.sql};
	}
	if (!db) return;
	return {source, database: db, table, column: source || keys[at + 1] === "." ? undefined : tokens[at].name, from, to};
}

const success = (result: DatabaseSqlHover | null): AppClient.Result<DatabaseSqlHover | null> =>
	({success: true, code: 200, message: "success", result});

// One instance per console and metadata revision. Never cache SQL text, live
// session lookups, failures or temporary tables. Only reuse successful metadata
// under the same document credential for a short burst of pointer movement.
export function createRemoteHover(api: Manager): Manager["sqlHover"] {
	const cache = new Map<string, {until: number; value: DatabaseSqlHover}>();
	const account = readCredential(sessionKey())?.token;
	return async (id, input, signal) => {
		if (signal.aborted) return success(null);
		if (input.session !== undefined) {
			cache.clear();
			return api.sqlHover(id, input, signal);
		}
		const item = resolve(input);
		if (item === undefined) return api.sqlHover(id, input, signal);
		if (item === null || "kind" in item) return success(item);
		const {database, table, column, from, to} = item;
		const key = JSON.stringify([id, database, table, column]);
		const sameAccount = account && account === readCredential(sessionKey())?.token;
		if (!sameAccount) cache.clear();
		const hit = cache.get(key);
		if (hit && hit.until > Date.now()) return success({...hit.value, from, to});

		let value: DatabaseSqlHover;
		if (column) {
			const response = await api.columnDdl(id, {database, table, column}, undefined, signal);
			if (signal.aborted) return success(null);
			if (!response.success) return {...response, result: null};
			if (!response.result) return success(null);
			value = {...response.result, from, to};
		} else {
			const response = await api.ddlDefinition({connectionId: id, database, table}, {}, signal);
			if (signal.aborted) return success(null);
			if (!response.success) return {...response, result: null};
			if (!response.result) return success(null);
			value = {kind: "table", definition: response.result, from, to};
		}
		if (sameAccount && (value.kind === "table" ? value.definition.kind : value.tableKind) !== "temporary" &&
			JSON.stringify(value).length < 64 * 1024) {
			if (cache.size >= 24) cache.delete(cache.keys().next().value!);
			cache.set(key, {until: Date.now() + 5_000, value});
		}
		return success(value);
	};
}

// Navigation only applies to the physical FROM/JOIN occurrence. Unlike hover,
// recheck metadata with the service even if the same table was just displayed.
export async function remoteDdlReference(api: Pick<typeof manager, "ddlReference" | "ddlDefinition">,
	id: string, input: DatabaseDdlReference): Promise<AppClient.Result<DatabaseDdlReferenceResult>> {
	const item = input.session === undefined ? resolve(input) : undefined;
	if (item === undefined) return api.ddlReference(id, input);
	if (!item || !("source" in item) || !item.source) {
		return {success: true, code: 200, message: "success", result: {definition: null}};
	}
	const response = await api.ddlDefinition({connectionId: id, database: item.database, table: item.table});
	if (!response.success) return {...response, result: undefined};
	return {...response, result: {definition: response.result}};
}
