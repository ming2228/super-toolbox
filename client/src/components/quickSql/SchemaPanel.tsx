import {useDataImportSuccess} from "../../utils/dataImport.ts";
import {showImportDraft} from "../../utils/showImportDraft.tsx";
import {useEffect, useMemo, useRef, useState} from "react";
import {Button, Input, Popconfirm, Tabs, message} from "antd";
import {DownOutlined, ReloadOutlined, UpOutlined} from "@ant-design/icons";
import quickSql, {type SqlProjectDetail, type SqlSchema} from "../../http/quickSql.ts";
import SchemaForm from "./SchemaForm.tsx";
import {Compartment, EditorState} from "@codemirror/state";
import {EditorView, MatchDecorator, Decoration, ViewPlugin} from "@codemirror/view";
import {basicSetup} from "codemirror";
import {MySQL, PostgreSQL, SQLite, sql} from "@codemirror/lang-sql";
import {oneDark} from "@codemirror/theme-one-dark";

const SCHEMA_SAVE_DEBOUNCE_MS = 300;

type SchemaTab = "form" | "ddl";
const DIALECT = {mysql: MySQL, pgsql: PostgreSQL, sqlite: SQLite} as const;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type SearchMatch = {from: number; to: number};

function findAllMatches(text: string, keyword: string): SearchMatch[] {
	const q = keyword.trim();
	if (!q) return [];
	const re = new RegExp(escapeRegExp(q), "gi");
	const matches: SearchMatch[] = [];
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		matches.push({from: m.index, to: m.index + m[0].length});
		if (m[0].length === 0) re.lastIndex += 1;
	}
	return matches;
}

function buildSqlLanguage(dialect: SqlProjectDetail["dialect"]) {
	// For DDL editor, we don't need completion schema, so keep schema empty for speed.
	// `@codemirror/lang-sql` only needs the dialect to tokenize SQL.
	return sql({dialect: DIALECT[dialect], schema: {tables: []}});
}

export type SchemaPanelProps = {
	project: SqlProjectDetail;
	/** 结构变更（表单 PUT schema / 应用 DDL / 刷新结构）成功后，把最新详情同步回外层项目状态。 */
	onProjectUpdate: (project: SqlProjectDetail) => void;
};

/**
 * 表结构面板：自定义项目在“表单”Tab 编辑并 300ms 防抖 PUT /schema；切到“DDL”Tab 时
 * 用服务端返回的 `ddl`（schemaToDdl 生成）填充只读展示，点击“应用到结构”POST /parse-ddl。
 * 连接数据库项目两个 Tab 均只读，仅能通过“刷新结构”重新introspect。
 *
 * 依赖调用方在切换项目时以 `key={project.id}` 重建本组件，本地表单/DDL 编辑态无需跨项目手动重置。
 */
export default function SchemaPanel({project, onProjectUpdate}: SchemaPanelProps) {
	const readOnly = project.source === "connection";

	const [activeTab, setActiveTab] = useState<SchemaTab>("form");
	const [formSchema, setFormSchema] = useState<SqlSchema>(project.schema);
	const [ddlText, setDdlText] = useState<string>(project.ddl);
	const [ddlKeyword, setDdlKeyword] = useState<string>("");
	const [ddlMatchIndex, setDdlMatchIndex] = useState(0);
	const [refreshing, setRefreshing] = useState(false);
	const [applying, setApplying] = useState(false);

	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingSchemaRef = useRef<SqlSchema | null>(null);

	const overwrittenRef = useRef(false);
	useDataImportSuccess("sql", ({overwritten}) => {
		if (!overwritten.sql?.includes(project.name)) return;
		overwrittenRef.current = true;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		if (pendingSchemaRef.current) {
			showImportDraft(project.name, JSON.stringify(pendingSchemaRef.current, null, 2));
			pendingSchemaRef.current = null;
		}
		if (!readOnly && activeTab === "ddl" && ddlText !== project.ddl) {
			showImportDraft(project.name, ddlText);
		}
	});

	// 连接数据库项目的 schema/ddl 完全由服务端 introspect 决定；刷新结构后同步到本地只读展示。
	useEffect(() => {
		if (!readOnly) return;
		setFormSchema(project.schema);
		setDdlText(project.ddl);
		setDdlKeyword("");
		setDdlMatchIndex(0);
	}, [readOnly, project.schema, project.ddl]);

	useEffect(() => {
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			// best-effort：组件因切换项目被卸载时，把尚未落盘的修改发出去（不等待结果）。
			if (pendingSchemaRef.current) {
				void quickSql.putSchema(project.id, pendingSchemaRef.current);
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const saveSchema = async (schema: SqlSchema) => {
		try {
			const res = await quickSql.putSchema(project.id, schema);
			if (overwrittenRef.current) return;
			if (res.code === 200 && res.result) {
				if (pendingSchemaRef.current === schema) pendingSchemaRef.current = null;
				onProjectUpdate(res.result);
			} else {
				message.error(res.message || "保存结构失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "保存结构失败");
		}
	};

	const handleFormChange = (schema: SqlSchema) => {
		setFormSchema(schema);
		if (readOnly || activeTab !== "form") return;
		pendingSchemaRef.current = schema;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		saveTimerRef.current = setTimeout(() => {
			saveTimerRef.current = null;
			void saveSchema(schema);
		}, SCHEMA_SAVE_DEBOUNCE_MS);
	};

	const handleTabChange = (key: string) => {
		const nextTab = key as SchemaTab;
		if (nextTab === "ddl") setDdlText(project.ddl);
		setActiveTab(nextTab);
	};

	const handleApplyDdl = async () => {
		setApplying(true);
		try {
			const res = await quickSql.parseDdl(project.id, ddlText);
			if (overwrittenRef.current) return;
			if (res.code === 200 && res.result) {
				message.success("已应用到结构");
				onProjectUpdate(res.result);
				setFormSchema(res.result.schema);
			} else {
				message.error(res.message || "DDL 解析失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "DDL 解析失败");
		} finally {
			setApplying(false);
		}
	};

	const handleRefreshSchema = async () => {
		setRefreshing(true);
		try {
			const res = await quickSql.refreshSchema(project.id);
			if (overwrittenRef.current) return;
			if (res.code === 200 && res.result) {
				message.success("已刷新结构");
				onProjectUpdate(res.result);
				return;
			}
			const msg = res.message || "刷新结构失败";
			message.error(msg);
		} catch (e) {
			const msg = e instanceof Error ? e.message : "刷新结构失败";
			message.error(msg);
		} finally {
			setRefreshing(false);
		}
	};

	const ddlMatches = useMemo(() => findAllMatches(ddlText, ddlKeyword), [ddlText, ddlKeyword]);
	const hasDdlMatches = ddlMatches.length > 0;
	const goDdlMatch = (delta: number) => {
		if (!hasDdlMatches) return;
		setDdlMatchIndex((i) => (i + delta + ddlMatches.length) % ddlMatches.length);
	};
	const handleDdlKeywordChange = (next: string) => {
		setDdlKeyword(next);
		setDdlMatchIndex(0);
	};

	useEffect(() => {
		if (!hasDdlMatches) {
			if (ddlMatchIndex !== 0) setDdlMatchIndex(0);
			return;
		}
		if (ddlMatchIndex >= ddlMatches.length) setDdlMatchIndex(ddlMatches.length - 1);
	}, [ddlMatchIndex, ddlMatches.length, hasDdlMatches]);

	const extra = readOnly ? (
		<Popconfirm
			title="重新从数据库连接读取表结构？"
			okText="刷新"
			cancelText="取消"
			onConfirm={() => void handleRefreshSchema()}
		>
			<Button size="small" icon={<ReloadOutlined />} loading={refreshing}>
				刷新结构
			</Button>
		</Popconfirm>
	) : activeTab === "ddl" ? (
		<Button size="small" type="primary" loading={applying} onClick={() => void handleApplyDdl()}>
			应用到结构
		</Button>
	) : null;

	return (
		<div className="quick-sql-schema-panel">
			<Tabs
				size="small"
				className="quick-sql-schema-tabs"
				activeKey={activeTab}
				destroyOnHidden
				onChange={handleTabChange}
				tabBarExtraContent={extra}
				items={[
					{
						key: "form",
						label: "表单",
						children: (
							<div className="quick-sql-schema-tab-body">
								<SchemaForm schema={formSchema} readOnly={readOnly} onChange={handleFormChange} />
							</div>
						)
					},
					{
						key: "ddl",
						label: "DDL",
						children: (
							<div className="quick-sql-schema-ddl-wrap">
								<div className="quick-sql-schema-ddl-toolbar">
									<Input
										allowClear
										size="small"
										className="quick-sql-schema-ddl-search"
										placeholder="搜索并高亮关键字"
										value={ddlKeyword}
										onChange={(e) => handleDdlKeywordChange(e.target.value)}
										onPressEnter={(e) => {
											e.preventDefault();
											goDdlMatch(e.shiftKey ? -1 : 1);
										}}
									/>
									<span className="quick-sql-schema-ddl-search-meta">
										{ddlKeyword.trim() ? `${hasDdlMatches ? ddlMatchIndex + 1 : 0}/${ddlMatches.length}` : ""}
									</span>
									<Button
										size="small"
										icon={<UpOutlined />}
										disabled={!hasDdlMatches}
										aria-label="上一个搜索结果"
										onClick={() => goDdlMatch(-1)}
									/>
									<Button
										size="small"
										icon={<DownOutlined />}
										disabled={!hasDdlMatches}
										aria-label="下一个搜索结果"
										onClick={() => goDdlMatch(1)}
									/>
								</div>

								<DdlCodeEditor
									key={project.id}
									dialect={project.dialect}
									readOnly={readOnly}
									value={ddlText}
									onChange={setDdlText}
									keyword={ddlKeyword}
									activeIndex={ddlMatchIndex}
								/>
							</div>
						)
					}
				]}
			/>
		</div>
	);
}

function DdlCodeEditor({
	dialect,
	readOnly,
	value,
	onChange,
	keyword,
	activeIndex
}: {
	dialect: SqlProjectDetail["dialect"];
	readOnly: boolean;
	value: string;
	onChange: (v: string) => void;
	keyword: string;
	activeIndex: number;
}) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);

	const languageCompartment = useRef(new Compartment()).current;
	const editableCompartment = useRef(new Compartment()).current;
	const highlightCompartment = useRef(new Compartment()).current;

	const onChangeRef = useRef(onChange);
	const lastEmittedRef = useRef(value);
	onChangeRef.current = onChange;

	const highlightExtension = useMemo(() => {
		const q = keyword.trim();
		if (!q) return [];
		const re = new RegExp(escapeRegExp(q), "gi");
		const deco = Decoration.mark({class: "quick-sql-ddl-highlight"});
		const decorator = new MatchDecorator({
			regexp: re,
			decoration: deco
		});

		return ViewPlugin.define(
			(view) => ({
				decorations: decorator.createDeco(view),
				update(u) {
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					(this as any).decorations = decorator.updateDeco(u, (this as any).decorations);
				}
			}),
			{decorations: (v) => v.decorations}
		);
	}, [keyword]);

	useEffect(() => {
		if (!containerRef.current) return;
		const state = EditorState.create({
			doc: value,
			extensions: [
				basicSetup,
				oneDark,
				languageCompartment.of(buildSqlLanguage(dialect)),
				editableCompartment.of(EditorView.editable.of(!readOnly)),
				highlightCompartment.of(highlightExtension),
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
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({
			effects: [
				languageCompartment.reconfigure(buildSqlLanguage(dialect)),
				editableCompartment.reconfigure(EditorView.editable.of(!readOnly)),
				highlightCompartment.reconfigure(highlightExtension)
			]
		});
	}, [dialect, readOnly, highlightExtension, languageCompartment, editableCompartment, highlightCompartment]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		if (value === lastEmittedRef.current) return;
		const current = view.state.doc.toString();
		if (current === value) return;
		lastEmittedRef.current = value;
		view.dispatch({changes: {from: 0, to: current.length, insert: value}});
	}, [value]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const matches = findAllMatches(view.state.doc.toString(), keyword);
		if (!matches.length) return;
		const i = Math.min(Math.max(0, activeIndex), matches.length - 1);
		const {from, to} = matches[i];
		view.dispatch({
			selection: {anchor: from, head: to},
			effects: EditorView.scrollIntoView(from, {y: "center"})
		});
	}, [keyword, activeIndex]);

	return <div className="quick-sql-ddl-cm-editor" ref={containerRef} />;
}
