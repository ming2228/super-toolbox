import {pickedCompletion, type Completion, type CompletionContext, type CompletionSource} from "@codemirror/autocomplete";
import {ensureSyntaxTree} from "@codemirror/language";
import {EditorSelection} from "@codemirror/state";
import {isMysqlKeyword, mysqlIdentifier, quoteMysqlIdentifier} from "../../utils/mysqlIdentifier.ts";
import {mysqlMatch} from "./mysqlMatch.ts";
import {mysqlContext} from "./mysqlContext.ts";
import {mysqlFunctions} from "./mysqlFunctions.ts";
import {mysqlScope, type Catalogs} from "./mysqlScope.ts";

type Metadata = {
	database: string;
	databases: string[];
	load: (database: string) => Promise<[string, string, string][]>;
};

const same = (left: string, right?: string) => left.toLowerCase() === right?.toLowerCase();

const applyFunction: Completion["apply"] = (view, completion, from, to) => {
	const {state} = view;
	const name = completion.label;
	const changes = state.changeByRange(range => {
		const start = range.from + from - state.selection.main.from;
		const end = range.from + to - state.selection.main.from;
		if (start < 0 || end > state.doc.length || state.sliceDoc(start, end) !== state.sliceDoc(from, to)) return {range};
		const existing = /^\s*\(/.exec(state.sliceDoc(end, state.doc.lineAt(end).to))?.[0];
		return {
			changes: {from: start, to: end, insert: existing ? name : name + "()"},
			range: EditorSelection.cursor(start + name.length + (existing?.length ?? 1))
		};
	});
	view.dispatch({...changes, annotations: pickedCompletion.of(completion), userEvent: "input.complete", scrollIntoView: true});
};

const functions = mysqlFunctions.map(({name, signature, description, kind}) => ({
	kind,
	option: {label: name, type: "function", detail: signature.slice(name.length), info: description, apply: applyFunction}
}));

function statement(context: Pick<CompletionContext, "state" | "pos" | "explicit">) {
	const {state, pos} = context;
	const root = ensureSyntaxTree(state, pos, 25)?.topNode;
	if (!root) return null;
	const node = root.resolveInner(pos, -1);
	if (node.name.endsWith("Comment") || node.name === "String") return null;
	if (node.name === "QuotedIdentifier" && pos === node.to && pos > node.from + 1 && state.sliceDoc(pos - 1, pos) === "`") return null;
	const left = root.childBefore(pos);
	const right = root.childAfter(pos);
	const start = left?.name === "Statement" && !(left.to <= pos && left.lastChild?.name === ";")
		? left.from : left?.to ?? 0;
	const end = right?.name === "Statement" ? right.to : pos;
	const before = state.sliceDoc(start, pos);
	const match = /(`?)([\w$\u0080-\uffff]*)$/.exec(before)!;
	const prefix = match[2].toLowerCase();
	const quoted = !!match[1];
	if (!prefix && !quoted && !context.explicit && !/[\s.(,=<>]$/.test(before)) return null;
	if (/^\d+$/.test(prefix)) return null;
	const from = pos - match[0].length;
	const suffix = prefix || quoted ? /^[\w$\u0080-\uffff]*/.exec(state.sliceDoc(pos, end))![0] : "";
	const to = pos + suffix.length + Number(quoted && state.sliceDoc(pos + suffix.length, pos + suffix.length + 1) === "`");
	const sql = state.sliceDoc(start, from) + " " + state.sliceDoc(to, end);
	return {sql, cursor: from - start, from, to, prefix, quoted};
}

const applyUnion: Completion["apply"] = (view, completion, from, to) => {
	const {state} = view;
	const changes = state.changeByRange(range => {
		// Resolve the current arm at acceptance, since other edits or cursors
		// can change the query boundaries while the popup is open.
		const input = statement({state, pos: range.head, explicit: true});
		if (!input || input.quoted || state.sliceDoc(input.from, input.to) !== state.sliceDoc(from, to)) return {range};
		const scope = mysqlScope(input.sql, input.cursor, new Map(), "");
		if (!scope) return {range};
		const {keywords, unionRange} = mysqlContext(scope.before, scope.after);
		if (!keywords?.includes(completion.label)) return {range};
		const offset = input.from - scope.before.length;
		const edits = unionRange ? [
			{from: offset + unionRange.from, insert: "("},
			{from: offset + unionRange.to, insert: ")"}
		] : [];
		return {
			changes: [...edits, {from: input.from, to: input.to, insert: completion.label}],
			range: EditorSelection.cursor(input.from + edits.length + completion.label.length)
		};
	});
	view.dispatch({...changes, annotations: pickedCompletion.of(completion), userEvent: "input.complete", scrollIntoView: true});
};

// This cache lives for one console and one metadata revision. Concurrent keystrokes
// share the same request, including the first reference to a different database.
export function mysqlCompletionSource({database, databases, load}: Metadata): CompletionSource {
	const catalogs: Catalogs = new Map();
	const loads = new Map<string, Promise<void>>();
	const loaded = new Set<string>();
	function ensure(db: string) {
		const pending = loads.get(db);
		if (pending) return pending;
		const request = load(db).then(rows => {
			const batch: Catalogs = new Map();
			for (const [catalog, table, field] of rows) {
				let tables = batch.get(catalog);
				if (!tables) batch.set(catalog, tables = new Map());
				let fields = tables.get(table);
				if (!fields) tables.set(table, fields = []);
				fields.push(field);
			}
			for (const [catalog, tables] of batch) {
				if (db || !catalogs.has(catalog)) catalogs.set(catalog, tables);
			}
			loaded.add(db);
		}).catch(() => {
			// Still offer SQL syntax if metadata is temporarily unavailable.
			setTimeout(() => loads.delete(db), 5000);
		});
		loads.set(db, request);
		return request;
	}

	return async context => {
		const input = statement(context);
		if (!input) return null;
		const {sql, cursor, from, to, prefix, quoted} = input;
		const scope = mysqlScope(sql, cursor, catalogs, database);
		if (!scope) return null;
		const site = mysqlContext(scope.before, scope.after);
		const names = new Set([...databases, ...catalogs.keys()]);
		const resolve = (name: string) => names.has(name) ? name : [...names].find(n => same(n, name));
		const needed = new Set<string>();
		if (site.kind === "table") {
			const target = site.catalog ? resolve(site.catalog) : database;
			if (target !== undefined) needed.add(target);
		} else if (["qualified", "expression", "column", "using"].includes(site.kind)) {
			for (const name of scope.catalogsUsed) {
				const target = name === database ? database : resolve(name);
				if (target !== undefined) needed.add(target);
			}
		}
		let active = scope;
		for (const db of needed) if (loaded.has(db)) needed.delete(db);
		if (needed.size) {
			await Promise.all([...needed].map(ensure));
			if (context.aborted) return null;
			active = mysqlScope(sql, cursor, catalogs, database) ?? scope;
		}

		const options: Completion[] = [];
		const highlights = new Map<string, number[]>();
		// Flush identifiers before syntax. Within each group, equal-quality
		// matches keep the original metadata or curated suggestion order.
		const buckets: Completion[][] = [];
		function flush() {
			for (const bucket of buckets) if (bucket) for (const option of bucket) options.push(option);
			buckets.length = 0;
		}
		function add(option: Completion, match = mysqlMatch(option.label, prefix)) {
			if (!match) return;
			(buckets[match.rank] ??= []).push(option);
			highlights.set(option.label, match.ranges);
		}
		// If a typed qualifier also needs quoting, replace it in the same completion transaction.
		let replaceFrom = from;
		let qualifierText = "";
		const {qualifier} = site;
		if (qualifier && isMysqlKeyword(qualifier.key)) {
			replaceFrom -= scope.before.length - qualifier.from;
			qualifierText = quoteMysqlIdentifier(scope.before.slice(qualifier.from, qualifier.to)) + scope.before.slice(qualifier.to);
		}
		const addName = (label: string, type: string, detail?: string, owner?: string) => {
			const match = mysqlMatch(label, prefix);
			if (!match) return;
			const apply = (owner ? mysqlIdentifier(owner) + "." : qualifierText) + (quoted ? quoteMysqlIdentifier(label) : mysqlIdentifier(label));
			add({label, type, detail, apply}, match);
		};
		if (site.kind === "table" || site.kind === "database") {
			if (site.kind === "table") {
				if (!site.catalog) for (const name of active.ctes.keys()) addName(name, "type", "CTE");
				const target = site.catalog ? resolve(site.catalog) : database;
				for (const [db, tables] of catalogs) {
					names.add(db);
					if (target !== "" && target !== db) continue;
					for (const name of tables.keys()) addName(name, "type", db, target === "" ? db : undefined);
				}
			}
			if (!site.catalog) for (const db of names) addName(db, "namespace", "数据库");
		} else if (site.kind === "using") {
			const joined = active.sources.at(-1);
			const left = new Set(active.sources.slice(0, -1).flatMap(s => s.columns));
			for (const col of joined?.columns ?? []) if (left.has(col)) addName(col, "property", "共同字段");
		} else if (["expression", "qualified", "column"].includes(site.kind)) {
			if (site.kind === "expression") {
				for (const alias of active.aliases) addName(alias, "property", "查询别名");
			}
			const qualified = site.kind === "qualified";
			const sources = qualified ? active.sources.filter(s => same(s.alias || s.name, qualifier?.name ?? qualifier?.key)
				&& (!site.catalog || same(s.database ?? database, site.catalog))) : active.sources;
			const counts = new Map<string, number>();
			for (const s of sources) for (const col of s.columns) counts.set(col, (counts.get(col) ?? 0) + 1);
			for (const s of sources) {
				const detail = s.alias && s.alias !== s.name ? s.alias + " · " + s.name : s.name;
				for (const col of s.columns) {
					const owner = qualified || site.unqualified ? undefined : s.alias || (counts.get(col)! > 1 ? s.name : undefined);
					addName(col, "property", detail, owner);
				}
			}
			if (site.kind === "expression") {
				for (const s of sources) if (s.alias) addName(s.alias, "variable", s.name);
			}
		}
		flush();
		if (!quoted) {
			for (const label of site.keywords ?? []) {
				const apply = label === "union" || label === "union all" ? applyUnion : undefined;
				add({label, type: "keyword", apply});
			}
			if (site.kind === "expression") {
				for (const {kind, option} of functions) {
					if (site.functions !== "all" && kind === "window") continue;
					if (site.functions === "scalar" && kind === "aggregate") continue;
					add(option);
				}
			}
		}
		flush();
		if (!options.length) return null;
		return {from: replaceFrom, to, options, filter: false, getMatch: option => highlights.get(option.label) ?? []};
	};
}
