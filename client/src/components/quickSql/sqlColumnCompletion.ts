import {EditorView} from "@codemirror/view";
import {
	ifNotIn,
	insertCompletionText,
	pickedCompletion,
	startCompletion,
	type Completion,
	type CompletionSource
} from "@codemirror/autocomplete";
import {
	JDBC_TYPES,
	matchJdbcTypeCompletion,
	matchPlaceholderAttrCompletion
} from "../../utils/sqlPlaceholders.ts";

const TABLE_CONTEXT = new Set(["from", "join", "update", "into", "table"]);
const COLUMN_CONTEXT = new Set([
	"set",
	"where",
	"having",
	"on",
	"by",
	"select",
	"and",
	"or",
	"when",
	"then",
	"else",
	"returning",
	"between",
	"like",
	"in"
]);
const SQL_KEYWORD = new Set([
	...TABLE_CONTEXT,
	...COLUMN_CONTEXT,
	"inner",
	"left",
	"right",
	"full",
	"cross",
	"outer",
	"insert",
	"delete",
	"values",
	"as",
	"group",
	"order",
	"limit",
	"offset",
	"union",
	"with",
	"case",
	"not",
	"is",
	"using"
]);

const TOKEN_RE = /--[^\n]*|\/\*[\s\S]*?\*\/|'[^']*'|`[^`]*`|"[^"]*"|[A-Za-z_][\w$]*|\S/g;

type SqlContext = "dot" | "table" | "column" | "other";
type CompletionTable = {name: string; columns: {name: string; type?: string}[]};
export type ColumnCompletionSchema = {tables: CompletionTable[]};

function stripPrefix(text: string): string {
	return text.replace(/(?:`[\w$]*|"[\w$]*|[A-Za-z_]\w*)$/, "");
}

function classifyContext(textBeforeCursor: string): SqlContext {
	const body = stripPrefix(textBeforeCursor).trimEnd();
	if (body.endsWith(".")) return "dot";

	const tokens = body.match(TOKEN_RE) ?? [];
	for (let i = tokens.length - 1; i >= 0; i--) {
		const token = tokens[i];
		if (/^--|^\/\*|^'/.test(token)) continue;
		if (token === "," || token === "=" || token === ")") continue;
		if (token === "(") {
			for (let j = i - 1; j >= 0; j--) {
				const prev = tokens[j].toLowerCase();
				if (prev === "into") return "column";
				if (SQL_KEYWORD.has(prev)) break;
			}
			continue;
		}
		if (token === ".") return "dot";
		const kw = token.toLowerCase();
		if (TABLE_CONTEXT.has(kw)) return "table";
		if (COLUMN_CONTEXT.has(kw)) return "column";
		if (SQL_KEYWORD.has(kw)) return "other";
	}
	return "other";
}

function statementAround(doc: string, pos: number): string {
	const before = doc.slice(0, pos);
	const lastSemi = before.lastIndexOf(";");
	const start = lastSemi < 0 ? 0 : lastSemi + 1;
	const nextSemi = doc.indexOf(";", pos);
	const end = nextSemi < 0 ? doc.length : nextSemi;
	return doc.slice(start, end);
}

function mentionedTables(statement: string, schema: ColumnCompletionSchema): CompletionTable[] {
	const stripped = statement
		.replace(/--[^\n]*/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/'(?:''|[^'])*'/g, " ");
	const found: CompletionTable[] = [];
	const seen = new Set<string>();
	const re = /`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|\b([A-Za-z_][\w$]*)\b/g;
	for (let m = re.exec(stripped); m; m = re.exec(stripped)) {
		const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
		const table = schema.tables.find((t) => t.name.toLowerCase() === raw.toLowerCase());
		if (table && !seen.has(table.name)) {
			seen.add(table.name);
			found.push(table);
		}
	}
	return found;
}

function quoteIdent(name: string, quote: string): string {
	if (/^[a-z_][a-z_\d]*$/.test(name)) return name;
	return quote + name + quote;
}

function columnOptions(tables: CompletionTable[], quote: string): Completion[] {
	return tables.flatMap((table) =>
		table.columns.map((col) => ({
			label: col.name,
			type: "property",
			detail: table.name + (col.type ? ` · ${col.type}` : ""),
			apply: quoteIdent(col.name, quote),
			boost: 2
		}))
	);
}

function insideOpenPlaceholder(text: string): boolean {
	const open = text.lastIndexOf("#{");
	if (open < 0) return false;
	return !text.slice(open).includes("}");
}

const JDBC_TYPE_OPTIONS: Completion[] = JDBC_TYPES.map((label) => ({
	label,
	type: "type",
	boost: 50
}));

const JDBC_ATTR_OPTIONS: Completion[] = [
	{
		label: "jdbcType",
		type: "keyword",
		detail: "占位符类型",
		boost: 99,
		apply(view, completion, from, to) {
			view.dispatch({
				...insertCompletionText(view.state, "jdbcType=", from, to),
				annotations: pickedCompletion.of(completion)
			});
			startCompletion(view);
		}
	}
];

export function placeholderCompletionSource(): CompletionSource {
	return (context) => {
		const before = context.state.sliceDoc(0, context.pos);
		const typeMatch = matchJdbcTypeCompletion(before);
		if (typeMatch) {
			return {
				from: context.pos - typeMatch.prefix.length,
				options: JDBC_TYPE_OPTIONS,
				validFor: /^[A-Za-z_]*$/
			};
		}
		const attrMatch = matchPlaceholderAttrCompletion(before);
		if (!attrMatch) return null;
		return {
			from: context.pos - attrMatch.prefix.length,
			options: JDBC_ATTR_OPTIONS,
			validFor: /^[A-Za-z_]*$/
		};
	};
}

/** 在 `#{name,` 和 `jdbcType=` 后主动弹出补全（逗号/`=` 默认不会触发）。 */
export function placeholderCompletionTrigger() {
	return EditorView.updateListener.of((update) => {
		if (!update.docChanged) return;
		if (!update.transactions.some((tr) => tr.isUserEvent("input.type"))) return;
		const pos = update.state.selection.main.head;
		if (pos < 1) return;
		const ch = update.state.doc.sliceString(pos - 1, pos);
		if (ch !== "," && ch !== "=") return;
		const before = update.state.sliceDoc(0, pos);
		if (!matchPlaceholderAttrCompletion(before) && !matchJdbcTypeCompletion(before)) return;
		queueMicrotask(() => startCompletion(update.view));
	});
}

export function columnCompletionSource(schema: ColumnCompletionSchema, quote = "`"): CompletionSource {
	return ifNotIn(["String", "LineComment", "BlockComment"], (context) => {
		if (schema.tables.length === 0) return null;

		const ident = context.matchBefore(/\w*$/);
		const empty = !ident || ident.text.length === 0;
		const before = context.state.sliceDoc(0, context.pos);
		if (insideOpenPlaceholder(before)) return null;
		const kind = classifyContext(before);
		if (kind === "dot" || kind === "table") return null;

		const statement = statementAround(context.state.doc.toString(), context.pos);
		const tables = mentionedTables(statement, schema);
		const options =
			tables.length > 0
				? columnOptions(tables, quote)
				: kind === "column"
					? columnOptions(schema.tables, quote)
					: [];
		if (options.length === 0) return null;
		if (empty && !context.explicit && tables.length === 0) return null;

		return {
			from: ident?.from ?? context.pos,
			options,
			validFor: /^\w*$/
		};
	});
}
