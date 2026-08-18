import {forwardRef, useEffect, useImperativeHandle, useRef} from "react";
import {Compartment, EditorState} from "@codemirror/state";
import {EditorView, basicSetup} from "codemirror";
import {MySQL, PostgreSQL, SQLite, sql} from "@codemirror/lang-sql";
import {oneDark} from "@codemirror/theme-one-dark";
import type {SqlDialect, SqlSchema} from "../../http/quickSql.ts";
import {columnCompletionSource, placeholderCompletionSource, placeholderCompletionTrigger} from "./sqlColumnCompletion.ts";

const DIALECT = {mysql: MySQL, pgsql: PostgreSQL, sqlite: SQLite};
const IDENT_QUOTE: Record<SqlDialect, string> = {mysql: "`", pgsql: '"', sqlite: "`"};

function schemaMap(schema: SqlSchema): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const t of schema.tables) out[t.name] = t.columns.map((c) => c.name);
	return out;
}

function buildSqlExtension(dialect: SqlDialect, schema: SqlSchema) {
	const sqlDialect = DIALECT[dialect];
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
	schema: SqlSchema;
	value: string;
	onChange: (sql: string) => void;
	readOnly?: boolean;
};

/** 供外部（如校验结果列表）滚动/定位到编辑器内某一行的命令式接口。 */
export type SqlEditorHandle = {
	scrollToLine: (line: number) => void;
};

/** 挂载 CodeMirror；schema/dialect 变化时通过 Compartment 换语言扩展，不重建整个 editor。 */
const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
	{dialect, schema, value, onChange, readOnly},
	ref
) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const languageCompartment = useRef(new Compartment()).current;
	const editableCompartment = useRef(new Compartment()).current;
	const onChangeRef = useRef(onChange);
	const lastEmittedRef = useRef(value);
	onChangeRef.current = onChange;

	useEffect(() => {
		if (!containerRef.current) return;
		const state = EditorState.create({
			doc: value,
			extensions: [
				basicSetup,
				oneDark,
				languageCompartment.of(buildSqlExtension(dialect, schema)),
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
		view.dispatch({effects: languageCompartment.reconfigure(buildSqlExtension(dialect, schema))});
	}, [dialect, schema, languageCompartment]);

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
