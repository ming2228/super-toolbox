import {forwardRef, useEffect, useImperativeHandle, useRef} from "react";
import {Compartment, EditorState, Prec} from "@codemirror/state";
import {closeHoverTooltips, hoverTooltip, keymap} from "@codemirror/view";
import {EditorView, basicSetup} from "codemirror";
import {MySQL, PostgreSQL, SQLite, sql, type SQLNamespace} from "@codemirror/lang-sql";
import {oneDark} from "@codemirror/theme-one-dark";
import type {SqlDialect} from "../../http/quickSql.ts";
import {columnCompletionSource, placeholderCompletionSource, placeholderCompletionTrigger, type ColumnCompletionSchema} from "./sqlColumnCompletion.ts";

const DIALECT = {mysql: MySQL, pgsql: PostgreSQL, sqlite: SQLite};
const IDENT_QUOTE: Record<SqlDialect, string> = {mysql: "`", pgsql: '"', sqlite: "`"};
const metadataToken = new Set(["Identifier", "QuotedIdentifier", "String", "Keyword", "Builtin", "Type"]);

function schemaMap(schema: ColumnCompletionSchema): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const t of schema.tables) out[t.name] = t.columns.map((c) => c.name);
	return out;
}

function buildSqlExtension(dialect: SqlDialect, schema: ColumnCompletionSchema, completionSchema?: SQLNamespace, defaultSchema?: string) {
	const sqlDialect = DIALECT[dialect];
	if (completionSchema) return [
		sql({dialect: sqlDialect, schema: completionSchema, defaultSchema}),
		sqlDialect.language.data.of({autocomplete: columnCompletionSource(schema, IDENT_QUOTE[dialect])})
	];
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

export type SqlEditorProps = {
	dialect: SqlDialect;
	schema: ColumnCompletionSchema;
	value: string;
	onChange: (sql: string) => void;
	readOnly?: boolean;
	completionSchema?: SQLNamespace;
	defaultSchema?: string;
	onExecute?: (sql: string) => void;
	onTableReference?: (sql: string, position: number) => void;
	onHoverReference?: (sql: string, position: number, signal: AbortSignal) => Promise<{from: number; to: number; render: () => HTMLElement} | null>;
};

/** 供外部（如校验结果列表）滚动/定位到编辑器内某一行的命令式接口。 */
export type SqlEditorHandle = {
	scrollToLine: (line: number) => void;
};

/** 挂载 CodeMirror；schema/dialect 变化时通过 Compartment 换语言扩展，不重建整个 editor。 */
const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
	{dialect, schema, value, onChange, readOnly, completionSchema, defaultSchema, onExecute, onTableReference, onHoverReference},
	ref
) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const languageCompartment = useRef(new Compartment()).current;
	const editableCompartment = useRef(new Compartment()).current;
	const onChangeRef = useRef(onChange);
	const onExecuteRef = useRef(onExecute);
	const onTableReferenceRef = useRef(onTableReference);
	const onHoverReferenceRef = useRef(onHoverReference);
	const hoverRequest = useRef<AbortController | null>(null);
	const lastEmittedRef = useRef(value);
	onChangeRef.current = onChange;
	onExecuteRef.current = onExecute;
	onTableReferenceRef.current = onTableReference;
	onHoverReferenceRef.current = onHoverReference;

	useEffect(() => {
		if (!containerRef.current) return;
		let hoverSyntax: {doc: EditorState["doc"]; tree: ReturnType<typeof MySQL.language.parser.parse>} | undefined;
		const state = EditorState.create({
			doc: value,
			extensions: [
				basicSetup,
				oneDark,
				languageCompartment.of(buildSqlExtension(dialect, schema, completionSchema, defaultSchema)),
				Prec.high(keymap.of([{key: "Mod-Enter", run(view) {
					const execute = onExecuteRef.current;
					if (!execute) return false;
					const {from, to, empty} = view.state.selection.main;
					execute(empty ? view.state.doc.toString() : view.state.sliceDoc(from, to));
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
		hoverRequest.current?.abort();
		viewRef.current?.dispatch({effects: closeHoverTooltips});
	}, [onHoverReference]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({effects: languageCompartment.reconfigure(buildSqlExtension(dialect, schema, completionSchema, defaultSchema))});
	}, [dialect, schema, languageCompartment, completionSchema, defaultSchema]);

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

	return <div className="quick-sql-cm-editor" ref={containerRef} />;
});

export default SqlEditor;
