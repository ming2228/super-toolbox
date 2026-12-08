import {forwardRef, useEffect, useImperativeHandle, useRef} from "react";
import {Compartment, EditorState, Prec} from "@codemirror/state";
import {keymap} from "@codemirror/view";
import {EditorView, basicSetup} from "codemirror";
import {MySQL, PostgreSQL, SQLite, sql, type SQLNamespace} from "@codemirror/lang-sql";
import {oneDark} from "@codemirror/theme-one-dark";
import type {SqlDialect} from "../../http/quickSql.ts";
import {columnCompletionSource, placeholderCompletionSource, placeholderCompletionTrigger, type ColumnCompletionSchema} from "./sqlColumnCompletion.ts";

const DIALECT = {mysql: MySQL, pgsql: PostgreSQL, sqlite: SQLite};
const IDENT_QUOTE: Record<SqlDialect, string> = {mysql: "`", pgsql: '"', sqlite: "`"};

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
};

/** 供外部（如校验结果列表）滚动/定位到编辑器内某一行的命令式接口。 */
export type SqlEditorHandle = {
	scrollToLine: (line: number) => void;
};

/** 挂载 CodeMirror；schema/dialect 变化时通过 Compartment 换语言扩展，不重建整个 editor。 */
const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
	{dialect, schema, value, onChange, readOnly, completionSchema, defaultSchema, onExecute, onTableReference},
	ref
) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const languageCompartment = useRef(new Compartment()).current;
	const editableCompartment = useRef(new Compartment()).current;
	const onChangeRef = useRef(onChange);
	const onExecuteRef = useRef(onExecute);
	const onTableReferenceRef = useRef(onTableReference);
	const lastEmittedRef = useRef(value);
	onChangeRef.current = onChange;
	onExecuteRef.current = onExecute;
	onTableReferenceRef.current = onTableReference;

	useEffect(() => {
		if (!containerRef.current) return;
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
				EditorView.domEventHandlers({mousedown(event, view) {
					const open = onTableReferenceRef.current;
					if (!open || event.button !== 0 || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey ||
						!(event.target instanceof Node) || !view.contentDOM.contains(event.target)) return false;
					const hit = view.posAndSideAtCoords({x: event.clientX, y: event.clientY});
					if (!hit) return false;
					const position = hit.assoc < 0 ? hit.pos - 1 : hit.pos;
					if (position < 0 || position >= view.state.doc.length) return false;
					event.preventDefault();
					open(view.state.doc.toString(), position);
					return true;
				}}),
				editableCompartment.of(EditorView.editable.of(!readOnly)),
				EditorView.updateListener.of((update) => {
					if (!update.docChanged) return;
					const next = update.state.doc.toString();
					lastEmittedRef.current = next;
					onChangeRef.current(next);
				})
			]
		});
		const view = new EditorView({state, parent: containerRef.current});
		viewRef.current = view;
		return () => {
			view.destroy();
			viewRef.current = null;
		};
		// only mount once per component instance; callers remount via `key` to load a new document
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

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
