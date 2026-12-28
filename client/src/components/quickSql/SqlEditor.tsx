import {forwardRef, useEffect, useImperativeHandle, useRef, useState, type MouseEvent} from "react";
import {Compartment, EditorSelection, EditorState, Prec} from "@codemirror/state";
import {closeHoverTooltips, hoverTooltip, keymap, rectangularSelection} from "@codemirror/view";
import {EditorView, basicSetup} from "codemirror";
import {MySQL, PostgreSQL, SQLite, sql} from "@codemirror/lang-sql";
import type {CompletionSource} from "@codemirror/autocomplete";
import {oneDark} from "@codemirror/theme-one-dark";
import {Dropdown} from "antd";
import type {SqlDialect} from "../../http/quickSql.ts";
import {columnCompletionSource, placeholderCompletionSource, placeholderCompletionTrigger, type ColumnCompletionSchema} from "./sqlColumnCompletion.ts";
import {setSqlEditorAnnotations, sqlEditorAnnotations, type SqlEditorAnnotations} from "./SqlEditorAnnotations.ts";

const DIALECT = {mysql: MySQL, pgsql: PostgreSQL, sqlite: SQLite};
const IDENT_QUOTE: Record<SqlDialect, string> = {mysql: "`", pgsql: '"', sqlite: "`"};
const metadataToken = new Set(["Identifier", "QuotedIdentifier", "String", "Keyword", "Builtin", "Type"]);

function schemaMap(schema: ColumnCompletionSchema): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const t of schema.tables) out[t.name] = t.columns.map((c) => c.name);
	return out;
}

function buildSqlExtension(dialect: SqlDialect, schema?: ColumnCompletionSchema, completionSource?: CompletionSource) {
	const sqlDialect = DIALECT[dialect];
	// sql() installs generic keywords and table names that would mix into scoped suggestions.
	if (completionSource) return [
		sqlDialect.language,
		sqlDialect.language.data.of({autocomplete: completionSource})
	];
	if (!schema) return sql({dialect: sqlDialect});
	return [
		sql({dialect: sqlDialect, schema: schemaMap(schema)}),
		sqlDialect.language.data.of({
			autocomplete: columnCompletionSource(schema, IDENT_QUOTE[dialect])
		}),
		sqlDialect.language.data.of({
			autocomplete: placeholderCompletionSource()
		}),
		placeholderCompletionTrigger()
	];
}

type FormatSql = (sql: string) => string | undefined;
type FormatScope = "selection" | "document";
type ExecuteSql = (sql: string, from: number, source: string) => void;
type ExecutionScope = "selection" | "document" | "auto";

function executeEditor(view: EditorView, execute: ExecuteSql, scope: ExecutionScope) {
	const {state} = view;
	const source = state.doc.toString();
	const {from, to} = state.selection.main;
	const selection = state.sliceDoc(from, to);
	const useSelection = scope === "selection" || (scope === "auto" && state.selection.ranges.some((range) => !range.empty));
	const sql = useSelection ? selection : source;
	if (sql.trim()) execute(sql, useSelection ? from : 0, source);
}

function hasSelectedSql(state: EditorState): boolean {
	return state.selection.ranges.some(({from, to}) => Boolean(state.sliceDoc(from, to).trim()));
}

function formatEditor(view: EditorView, format: FormatSql, scope: FormatScope) {
	const {state} = view;
	if (!state.facet(EditorView.editable)) return;
	if (scope === "document") {
		const original = state.doc.toString();
		if (!original.trim()) return;
		const formatted = format(original);
		if (formatted !== undefined && formatted !== original) view.dispatch({
			changes: {from: 0, to: state.doc.length, insert: formatted},
			selection: {anchor: Math.min(state.selection.main.head, formatted.length)}, userEvent: "input.format"
		});
		return;
	}
	let failed = false;
	const transaction = state.changeByRange((range) => {
		const original = state.sliceDoc(range.from, range.to);
		if (failed || !original.trim()) return {range};
		const formatted = format(original.trim());
		if (formatted === undefined) {
			failed = true;
			return {range};
		}
		// Preserve whitespace at the selection boundaries, including the newline between statements.
		const insert = (original.match(/^\s+/)?.[0] ?? "") + formatted + (original.match(/\s+$/)?.[0] ?? "");
		if (insert === original) return {range};
		const end = range.from + insert.length;
		return {changes: {from: range.from, to: range.to, insert},
			range: range.anchor <= range.head ? EditorSelection.range(range.from, end) : EditorSelection.range(end, range.from)};
	});
	if (!failed && !transaction.changes.empty) view.dispatch({...transaction, userEvent: "input.format"});
}

export type SqlEditorProps = {
	dialect: SqlDialect;
	schema?: ColumnCompletionSchema;
	value: string;
	onChange: (sql: string) => void;
	readOnly?: boolean;
	completionSource?: CompletionSource;
	onExecute?: ExecuteSql;
	onSelectionChange?: () => void;
	onFormat?: FormatSql;
	executeDisabled?: boolean;
	onTableReference?: (sql: string, position: number) => void;
	onHoverReference?: (sql: string, position: number, signal: AbortSignal) => Promise<{from: number; to: number; render: () => HTMLElement} | null>;
	middleButtonSelection?: boolean;
	annotations?: SqlEditorAnnotations;
};

/** 供外部（如校验结果列表）滚动/定位到编辑器内某一行的命令式接口。 */
export type SqlEditorHandle = {
	scrollToLine: (line: number) => void;
	execute: () => void;
};

/** 挂载 CodeMirror；schema/dialect 变化时通过 Compartment 换语言扩展，不重建整个 editor。 */
const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
	{dialect, schema, value, onChange, readOnly, completionSource, onExecute, onSelectionChange, onFormat, executeDisabled,
		onTableReference, onHoverReference, middleButtonSelection, annotations},
	ref
) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const languageCompartment = useRef(new Compartment()).current;
	const editableCompartment = useRef(new Compartment()).current;
	const onChangeRef = useRef(onChange);
	const onExecuteRef = useRef(onExecute);
	const onSelectionChangeRef = useRef(onSelectionChange);
	const onFormatRef = useRef(onFormat);
	const onTableReferenceRef = useRef(onTableReference);
	const onHoverReferenceRef = useRef(onHoverReference);
	const hoverRequest = useRef<AbortController | null>(null);
	const lastEmittedRef = useRef(value);
	const [menuState, setMenuState] = useState({hasSql: false, hasSelection: false, hasPrimarySelection: false});
	onChangeRef.current = onChange;
	onExecuteRef.current = onExecute;
	onSelectionChangeRef.current = onSelectionChange;
	onFormatRef.current = onFormat;
	onTableReferenceRef.current = onTableReference;
	onHoverReferenceRef.current = onHoverReference;

	useEffect(() => {
		if (!containerRef.current) return;
		let hoverSyntax: {doc: EditorState["doc"]; tree: ReturnType<typeof MySQL.language.parser.parse>} | undefined;
		const state = EditorState.create({
			doc: value,
			extensions: [
				basicSetup,
				...(annotations ? [sqlEditorAnnotations] : []),
				...(middleButtonSelection ? [rectangularSelection({eventFilter: (event) => event.button === 1})] : []),
				oneDark,
				languageCompartment.of(buildSqlExtension(dialect, schema, completionSource)),
				Prec.high(keymap.of([{key: "Mod-Enter", run(view) {
					const execute = onExecuteRef.current;
					if (!execute) return false;
					executeEditor(view, execute, "auto");
					return true;
				}}, {key: "Mod-Alt-l", run(view) {
					const format = onFormatRef.current;
					if (!format) return false;
					const scope = hasSelectedSql(view.state) ? "selection" : "document";
					formatEditor(view, format, scope);
					return true;
				}}])),
				hoverTooltip(async (view, pos, side) => {
					const load = onHoverReferenceRef.current;
					if (!load) return null;
					const doc = view.state.doc;
					if (hoverSyntax?.doc !== doc) hoverSyntax = {doc, tree: MySQL.language.parser.parse(doc.toString())};
					const token = hoverSyntax.tree.resolveInner(pos, side);
					if (!metadataToken.has(token.name)) return null;
					const position = side < 0 ? pos - 1 : pos;
					if (position < token.from || position >= token.to || position >= doc.length) return null;
					hoverRequest.current?.abort();
					const controller = new AbortController();
					hoverRequest.current = controller;
					try {
						const info = await load(doc.toString(), position, controller.signal);
						if (!info || controller.signal.aborted || view.state.doc !== doc || onHoverReferenceRef.current !== load ||
							position < info.from || position >= info.to) return null;
						return {pos: info.from, end: info.to, create: () => ({dom: info.render()})};
					} finally {
						if (hoverRequest.current === controller) hoverRequest.current = null;
					}
				}, {hoverTime: 400, hideOnChange: true}),
				EditorView.domEventHandlers({mousedown(event, view) {
					const open = onTableReferenceRef.current;
					if (!open || event.button !== 0 || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey ||
						!(event.target instanceof Node) || !view.contentDOM.contains(event.target)) return false;
					const hit = view.posAndSideAtCoords({x: event.clientX, y: event.clientY});
					if (!hit) return false;
					const position = hit.assoc < 0 ? hit.pos - 1 : hit.pos;
					if (position < 0 || position >= view.state.doc.length) return false;
					const character = view.state.sliceDoc(position, position + 1);
					if (/\s/.test(character)) return false;
					const box = view.coordsForChar(position);
					if (!box || event.clientX < box.left || event.clientX > box.right ||
						event.clientY < box.top || event.clientY > box.bottom) return false;
					hoverRequest.current?.abort();
					view.dispatch({effects: closeHoverTooltips});
					event.preventDefault();
					open(view.state.doc.toString(), position);
					return true;
				}}),
				editableCompartment.of(EditorView.editable.of(!readOnly)),
				EditorView.updateListener.of((update) => {
					if (update.selectionSet && !update.startState.selection.eq(update.state.selection)) onSelectionChangeRef.current?.();
					if (!update.docChanged) return;
					hoverRequest.current?.abort();
					const next = update.state.doc.toString();
					lastEmittedRef.current = next;
					onChangeRef.current(next);
				})
			]
		});
		const view = new EditorView({state, parent: containerRef.current});
		viewRef.current = view;
		return () => {
			hoverRequest.current?.abort();
			hoverRequest.current = null;
			view.destroy();
			viewRef.current = null;
		};
		// only mount once per component instance; callers remount via `key` to load a new document
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		if (annotations) viewRef.current?.dispatch({effects: setSqlEditorAnnotations.of(annotations)});
	}, [annotations]);

	useEffect(() => {
		hoverRequest.current?.abort();
		viewRef.current?.dispatch({effects: closeHoverTooltips});
	}, [onHoverReference]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({effects: languageCompartment.reconfigure(buildSqlExtension(dialect, schema, completionSource))});
	}, [dialect, schema, languageCompartment, completionSource]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({effects: editableCompartment.reconfigure(EditorView.editable.of(!readOnly))});
	}, [readOnly, editableCompartment]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view || value === lastEmittedRef.current) return;
		const current = view.state.doc.toString();
		if (current === value) return;
		lastEmittedRef.current = value;
		view.dispatch({changes: {from: 0, to: current.length, insert: value}});
	}, [value]);

	useImperativeHandle(
		ref,
		() => ({
			execute() {
				const view = viewRef.current, run = onExecuteRef.current;
				if (view && run) executeEditor(view, run, "auto");
			},
			scrollToLine(line: number) {
				const view = viewRef.current;
				if (!view) return;
				const totalLines = view.state.doc.lines;
				const target = Math.min(Math.max(1, Math.floor(line)), totalLines);
				const {from} = view.state.doc.line(target);
				view.dispatch({selection: {anchor: from}, scrollIntoView: true});
				view.focus();
			}
		}),
		[]
	);

	const hasMenu = Boolean(onExecute && onFormat);
	const preventMouseDefault = (event: MouseEvent<HTMLDivElement>) => {
		// The wrapper receives the event after CodeMirror has handled it.
		if (((middleButtonSelection && event.button === 1) || (hasMenu && event.button === 2)) &&
			event.target instanceof Node && viewRef.current?.contentDOM.contains(event.target)) {
			event.preventDefault();
		}
	};
	const editor = <div className="quick-sql-cm-editor" ref={containerRef}
		onMouseDown={preventMouseDefault} onAuxClick={preventMouseDefault} />;
	if (!hasMenu) return editor;
	return <Dropdown trigger={["contextMenu"]} destroyOnHidden onOpenChange={(open) => {
		const view = viewRef.current;
		if (!open || !view) return;
		const {state} = view;
		const {from, to} = state.selection.main;
		setMenuState({hasSql: Boolean(state.doc.toString().trim()), hasPrimarySelection: Boolean(state.sliceDoc(from, to).trim()),
			hasSelection: hasSelectedSql(state)});
		hoverRequest.current?.abort();
		view.dispatch({effects: closeHoverTooltips});
	}} menu={{items: [
		{key: "executeSelection", label: "执行选中内容", disabled: executeDisabled || !menuState.hasPrimarySelection},
		{key: "execute", label: "执行", disabled: executeDisabled || !menuState.hasSql},
		{key: "formatSelection", label: "格式化选中代码", disabled: readOnly || !menuState.hasSelection},
		{key: "format", label: "格式化代码", disabled: readOnly || !menuState.hasSql}
	], onClick: ({key}) => {
		const view = viewRef.current;
		if (!view) return;
		view.focus();
		if (key === "execute" || key === "executeSelection") {
			if (!executeDisabled && onExecute) executeEditor(view, onExecute, key === "execute" ? "document" : "selection");
		} else if (onFormat) formatEditor(view, onFormat, key === "formatSelection" ? "selection" : "document");
	}}}>{editor}</Dropdown>;
});

export default SqlEditor;
