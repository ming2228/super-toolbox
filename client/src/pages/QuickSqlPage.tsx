import {browserParsing, queue} from "../parsing/dispatch.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {showImportDraft} from "../utils/showImportDraft.tsx";
import {useCallback, useEffect, useRef, useState} from "react";
import type {MouseEvent as ReactMouseEvent} from "react";
import {Button, Empty, Flex, List, Spin, Typography, message} from "antd";
import {CheckCircleOutlined, CopyOutlined, VerticalAlignMiddleOutlined} from "@ant-design/icons";
import quickSql, {
	type SqlProjectCreateBody,
	type SqlProjectDetail,
	type SqlProjectPublic,
	type SqlProjectUpdateBody,
	type SqlSnippet,
	type SqlValidateResult
} from "../http/quickSql.ts";
import ProjectList from "../components/quickSql/ProjectList.tsx";
import CreateProjectModal from "../components/quickSql/CreateProjectModal.tsx";
import EditConnectionModal from "../components/quickSql/EditConnectionModal.tsx";
import FileTreePanel from "../components/quickSql/FileTreePanel.tsx";
import SqlEditor, {type SqlEditorHandle} from "../components/quickSql/SqlEditor.tsx";
import SchemaPanel from "../components/quickSql/SchemaPanel.tsx";
import FillParamsModal from "../components/quickSql/FillParamsModal.tsx";
import {formatSql} from "../utils/sqlFormat.ts";
import {
	loadParamValues,
	placeholdersToDummySql,
	saveParamValues,
	substitutePlaceholders,
	uniqueParams,
	validatePlaceholders
} from "../utils/sqlPlaceholders.ts";

const CONTENT_SAVE_DEBOUNCE_MS = 300;
const SCHEMA_PANEL_MIN_HEIGHT = 120;
const SCHEMA_PANEL_MAX_HEIGHT = 640;
const SCHEMA_PANEL_DEFAULT_HEIGHT = 220;
const checkSql = queue(() => new Worker(new URL("../parsing/quickSql.worker.ts", import.meta.url), {type:"module"}), 90000);
const VALIDATE_HINT = "基于当前表结构的静态检查，不会执行。";

export default function QuickSqlPage() {
	const [projects, setProjects] = useState<SqlProjectPublic[]>([]);
	const [projectsLoading, setProjectsLoading] = useState(true);
	const [activeId, setActiveId] = useState("");
	const [deletingId, setDeletingId] = useState("");

	const [selectedSnippetId, setSelectedSnippetId] = useState<string | null>(null);
	const [activeSnippet, setActiveSnippet] = useState<SqlSnippet | null>(null);
	const [snippetLoading, setSnippetLoading] = useState(false);
	const [activeRestored, setActiveRestored] = useState(false);

	const [project, setProject] = useState<SqlProjectDetail | null>(null);
	const [projectLoading, setProjectLoading] = useState(false);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingSaveRef = useRef<{snippetId: string; content: string} | null>(null);
	const savingRef = useRef<typeof pendingSaveRef.current>(null);
	const validateSeqRef = useRef(0);
	const checking = useRef<AbortController | null>(null);

	const [schemaHeight, setSchemaHeight] = useState(SCHEMA_PANEL_DEFAULT_HEIGHT);

	const [createOpen, setCreateOpen] = useState(false);
	const [creating, setCreating] = useState(false);
	const [editingConnection, setEditingConnection] = useState<SqlProjectPublic | null>(null);
	const [editingConnectionSubmitting, setEditingConnectionSubmitting] = useState(false);

	const sqlEditorRef = useRef<SqlEditorHandle>(null);
	const [validateResult, setValidateResult] = useState<SqlValidateResult | null>(null);
	const [validating, setValidating] = useState(false);
	const [paramModalOpen, setParamModalOpen] = useState(false);

	const listSeq = useRef(0);
	const importSeq = useRef(0);
	const [projectRevision, setProjectRevision] = useState(0);
	const refreshProjects = useCallback(async () => {
		const seq = ++listSeq.current;
		const res = await quickSql.listProjects();
		if (seq !== listSeq.current) return [];
		if (res.code === 200 && Array.isArray(res.result)) {
			setProjects(res.result);
			return res.result;
		}
		message.error(res.message || "加载项目列表失败");
		return [];
	}, []);

	const restoreProjects = useCallback(async () => {
		const request = refreshProjects();
		const seq = listSeq.current;
		try {
			const list = await request;
			if (seq !== listSeq.current) return;
			const res = await quickSql.getActive();
			if (seq !== listSeq.current) return;
			if (res.code === 200 && res.result) {
				const {projectId, snippetId} = res.result;
				if (projectId && list.some((p) => p.id === projectId)) {
					setActiveId(projectId);
					setSelectedSnippetId(snippetId ?? null);
				}
			}
		} catch {
			/* best-effort restore, ignore failures */
		} finally {
			if (seq === listSeq.current) {
				setProjectsLoading(false);
				setActiveRestored(true);
			}
		}
	}, [refreshProjects]);

	useEffect(() => { void restoreProjects(); }, [restoreProjects]);

	useDataImportSuccess("sql", ({overwritten}) => {
		if (!activeRestored) {
			void restoreProjects();
			return;
		}
		void refreshProjects();
		const active = projects.find(p => p.id === activeId);
		if (!active || !overwritten.sql?.includes(active.name)) return;

		// 覆盖会重建片段和目录，旧片段 ID 不能继续保存或选中。
		importSeq.current++;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		const pending = pendingSaveRef.current ?? savingRef.current;
		if (pending) showImportDraft(activeSnippet?.name ?? active.name, pending.content);
		pendingSaveRef.current = null;
		savingRef.current = null;
		setSelectedSnippetId(null);
		setActiveSnippet(null);
		setProject(null);
		setProjectRevision(prev => prev + 1);
	});

	useEffect(() => {
		if (!activeRestored) return;
		void quickSql.setActive({projectId: activeId || null, snippetId: selectedSnippetId});
	}, [activeRestored, activeId, selectedSnippetId]);

	useEffect(() => {
		let cancelled = false;
		if (!selectedSnippetId) {
			setActiveSnippet(null);
			return;
		}
		setSnippetLoading(true);
		void quickSql
			.getSnippet(selectedSnippetId)
			.then((res) => {
				if (cancelled) return;
				if (res.code === 200 && res.result) {
					setActiveSnippet(res.result);
				} else {
					message.error(res.message || "加载 SQL 内容失败");
					setActiveSnippet(null);
				}
			})
			.finally(() => {
				if (!cancelled) setSnippetLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [selectedSnippetId]);

	useEffect(() => {
		let cancelled = false;
		if (!activeId) {
			setProject(null);
			return;
		}
		setProjectLoading(true);
		void quickSql
			.getProject(activeId)
			.then((res) => {
				if (cancelled) return;
				if (res.code === 200 && res.result) {
					setProject(res.result);
				} else {
					message.error(res.message || "加载项目详情失败");
					setProject(null);
				}
			})
			.finally(() => {
				if (!cancelled) setProjectLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [activeId, projectRevision]);

	/**
	 * 立即保存尚未落盘的编辑内容（切换 SQL 前 / 组件卸载前调用），避免丢失未保存的修改。
	 * 返回 false 表示保存失败，调用方应中止后续的导航（切换 snippet / project）。
	 */
	const flushPendingSave = useCallback(async (): Promise<boolean> => {
		const pending = pendingSaveRef.current;
		if (!pending) return true;
		if (saveTimerRef.current) {
			clearTimeout(saveTimerRef.current);
			saveTimerRef.current = null;
		}
		pendingSaveRef.current = null;
		savingRef.current = pending;
		const seq = importSeq.current;
		try {
			const res = await quickSql.updateSnippet(pending.snippetId, {content: pending.content});
			if (seq !== importSeq.current || savingRef.current !== pending) return false;
			if (res.code !== 200) {
				message.error(res.message || "保存失败");
				if (pendingSaveRef.current == null) pendingSaveRef.current = pending;
				return false;
			}
			return true;
		} catch (e) {
			if (seq !== importSeq.current || savingRef.current !== pending) return false;
			message.error(e instanceof Error ? e.message : "保存失败");
			if (pendingSaveRef.current == null) pendingSaveRef.current = pending;
			return false;
		} finally {
			if (savingRef.current === pending) savingRef.current = null;
		}
	}, []);

	useEffect(() => {
		return () => {
			void flushPendingSave();
			checking.current?.abort();
			validateSeqRef.current++;
		};
	}, [flushPendingSave]);

	const selectSnippet = useCallback(
		async (id: string | null) => {
			const ok = await flushPendingSave();
			if (!ok) return;
			setSelectedSnippetId(id);
		},
		[flushPendingSave]
	);

	const runValidate = useCallback(async (opts: {projectId: string; content: string}) => {
		const seq = ++validateSeqRef.current;
		setValidating(true);
		try {
			const placeholderIssues = validatePlaceholders(opts.content);
			if (placeholderIssues.length) {
				if (seq !== validateSeqRef.current) return;
				setValidateResult({ok: false, diagnostics: placeholderIssues});
				return;
			}
			const sql = placeholdersToDummySql(opts.content);
			if (browserParsing()) {
				if (!project || project.id !== opts.projectId) throw Error("请等待表结构加载完成");
				checking.current?.abort();
				checking.current = new AbortController();
				const result = await checkSql<SqlValidateResult>({sql, schema:project.schema, dialect:project.dialect}, checking.current.signal);
				if (seq === validateSeqRef.current) setValidateResult(result);
				return;
			}
			const res = await quickSql.validateSql(opts.projectId, sql);
			if (seq !== validateSeqRef.current) return;
			if (res.code === 200 && res.result) {
				setValidateResult(res.result);
			} else {
				message.error(res.message || "校验失败");
			}
		} catch (e) {
			if (seq !== validateSeqRef.current) return;
			message.error(e instanceof Error ? e.message : "校验失败");
		} finally {
			if (seq === validateSeqRef.current) setValidating(false);
		}
	}, [project]);

	const handleContentChange = useCallback(
		(content: string) => {
			const snippetId = selectedSnippetId;
			if (!snippetId) return;
			setActiveSnippet((prev) => (prev && prev.id === snippetId ? {...prev, content} : prev));
			checking.current?.abort();
			validateSeqRef.current++;
			setValidating(false);
			setValidateResult(null);
			pendingSaveRef.current = {snippetId, content};
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			saveTimerRef.current = setTimeout(() => {
				saveTimerRef.current = null;
				void flushPendingSave();
			}, CONTENT_SAVE_DEBOUNCE_MS);
		},
		[selectedSnippetId, flushPendingSave]
	);

	const submitCreate = useCallback(async (body: SqlProjectCreateBody): Promise<boolean> => {
		setCreating(true);
		try {
			const flushed = await flushPendingSave();
			if (!flushed) return false;
			const res = await quickSql.createProject(body);
			if (res.code === 200 && res.result) {
				message.success("项目已创建");
				await refreshProjects();
				setActiveId(res.result.id);
				setSelectedSnippetId(null);
				setCreateOpen(false);
				return true;
			}
			const msg = res.message || "创建失败";
			message.error(msg);
			return false;
		} finally {
			setCreating(false);
		}
	}, [refreshProjects, flushPendingSave]);

	const handleDeleteProject = useCallback(async (id: string) => {
		setDeletingId(id);
		try {
			if (activeId === id) await flushPendingSave();
			const res = await quickSql.deleteProject(id);
			if (res.code === 200) {
				message.success("已删除");
				if (activeId === id) {
					setActiveId("");
					setSelectedSnippetId(null);
				}
				await refreshProjects();
			} else {
				message.error(res.message || "删除失败");
			}
		} finally {
			setDeletingId("");
		}
	}, [activeId, refreshProjects, flushPendingSave]);

	const submitEditConnection = useCallback(
		async (body: SqlProjectUpdateBody): Promise<boolean> => {
			if (!editingConnection) return false;
			setEditingConnectionSubmitting(true);
			try {
				const res = await quickSql.updateProject(editingConnection.id, body);
				if (res.code === 200) {
					message.success("连接信息已更新");
					await refreshProjects();
					if (activeId === editingConnection.id) {
						const detail = await quickSql.getProject(editingConnection.id);
						if (detail.code === 200 && detail.result) setProject(detail.result);
					}
					return true;
				}
				message.error(res.message || "更新失败");
				return false;
			} catch (e) {
				message.error(e instanceof Error ? e.message : "更新失败");
				return false;
			} finally {
				setEditingConnectionSubmitting(false);
			}
		},
		[editingConnection, activeId, refreshProjects]
	);

	/** 拖拽顶部把手改变底部表结构面板高度（简单实现，不引入 split 库）。 */
	const handleSchemaResizeStart = useCallback(
		(e: ReactMouseEvent) => {
			e.preventDefault();
			const startY = e.clientY;
			const startHeight = schemaHeight;
			const onMove = (moveEvent: MouseEvent) => {
				const delta = startY - moveEvent.clientY;
				const next = Math.min(SCHEMA_PANEL_MAX_HEIGHT, Math.max(SCHEMA_PANEL_MIN_HEIGHT, startHeight + delta));
				setSchemaHeight(next);
			};
			const onUp = () => {
				window.removeEventListener("mousemove", onMove);
				window.removeEventListener("mouseup", onUp);
			};
			window.addEventListener("mousemove", onMove);
			window.addEventListener("mouseup", onUp);
		},
		[schemaHeight]
	);

	useEffect(() => {
		setValidateResult(null);
		setParamModalOpen(false);
		checking.current?.abort();
		setValidating(false);
		validateSeqRef.current++;
	}, [selectedSnippetId, project]);

	const handleValidate = useCallback(() => {
		if (!activeId || !activeSnippet) return;
		void runValidate({projectId: activeId, content: activeSnippet.content});
	}, [activeId, activeSnippet, runValidate]);

	const handleFormat = useCallback(() => {
		if (!project || !activeSnippet) return;
		const sql = activeSnippet.content;
		if (!sql.trim()) {
			message.info("没有可格式化的 SQL");
			return;
		}
		try {
			handleContentChange(formatSql(sql, project.dialect));
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		}
	}, [project, activeSnippet, handleContentChange]);

	const copyText = useCallback(async (text: string) => {
		try {
			await copyToClipboard(text);
			message.success("已复制到剪贴板");
		} catch {
			message.error("复制失败");
		}
	}, []);

	const handleCopy = useCallback(() => {
		if (!activeSnippet) return;
		const issues = validatePlaceholders(activeSnippet.content);
		if (issues.length) {
			setValidateResult({ok: false, diagnostics: issues});
			message.error(issues[0].message);
			return;
		}
		if (uniqueParams(activeSnippet.content).length === 0) {
			void copyText(activeSnippet.content);
			return;
		}
		setParamModalOpen(true);
	}, [activeSnippet, copyText]);

	const handleCopyWithParams = useCallback(
		(values: Record<string, string>) => {
			if (!activeSnippet || !project) return;
			try {
				const sql = substitutePlaceholders(activeSnippet.content, values, project.dialect);
				saveParamValues(activeSnippet.id, values);
				setParamModalOpen(false);
				void copyText(sql);
			} catch (e) {
				message.error(e instanceof Error ? e.message : "复制失败");
			}
		},
		[activeSnippet, project, copyText]
	);

	const handleDiagnosticClick = useCallback((line: number | null) => {
		if (line == null) return;
		sqlEditorRef.current?.scrollToLine(line);
	}, []);

	const handleSelectProject = useCallback(
		(id: string) => {
			void (async () => {
				const ok = await flushPendingSave();
				if (!ok) return;
				setActiveId(id);
				setSelectedSnippetId(null);
			})();
		},
		[flushPendingSave]
	);

	return (
		<div className="quick-sql-page">
			<Flex className="quick-sql-page-body" gap={12}>
				<div className="quick-sql-col-projects">
					<ProjectList
						projects={projects}
						activeId={activeId}
						loading={projectsLoading}
						deletingId={deletingId}
						onSelect={handleSelectProject}
						onCreate={() => setCreateOpen(true)}
						onDelete={(id) => void handleDeleteProject(id)}
						onEditConnection={(p) => setEditingConnection(p)}
					/>
				</div>
				<div className="quick-sql-col-tree">
					<FileTreePanel
						key={projectRevision}
						projectId={activeId || null}
						selectedSnippetId={selectedSnippetId}
						onSelectSnippet={(id) => void selectSnippet(id)}
					/>
				</div>
				<Flex vertical className="flex-1" style={{minHeight: 0}}>
					{activeId && selectedSnippetId && project && activeSnippet && (
						<Flex align="center" gap="small" className="quick-sql-editor-toolbar">
							<Button size="small" loading={validating} onClick={() => void handleValidate()}>
								校验
							</Button>
							<Button size="small" icon={<VerticalAlignMiddleOutlined />} onClick={handleFormat}>
								格式化
							</Button>
							<Button size="small" icon={<CopyOutlined />} onClick={handleCopy}>
								复制
							</Button>
							<Typography.Text type="secondary" className="quick-sql-validate-hint">
								{VALIDATE_HINT}
							</Typography.Text>
						</Flex>
					)}
					{validateResult && (
						<div className="quick-sql-validate-result">
							{validateResult.ok ? (
								<Typography.Text type="success">
									<CheckCircleOutlined /> 校验通过，未发现问题
								</Typography.Text>
							) : (
								<List
									size="small"
									dataSource={validateResult.diagnostics}
									renderItem={(d, i) => (
										<List.Item
											key={i}
											className={d.line != null ? "quick-sql-validate-item-clickable" : undefined}
											onClick={() => handleDiagnosticClick(d.line)}
										>
											<Typography.Text type="danger">
												{d.line != null ? `第 ${d.line} 行：` : ""}
												{d.message}
											</Typography.Text>
										</List.Item>
									)}
								/>
							)}
						</div>
					)}
					<div className="flex-1 quick-sql-editor-container">
						{!activeId && <Empty description="请选择项目" />}
						{activeId && !selectedSnippetId && <Empty description="新建或选择一条 SQL" />}
						{activeId && selectedSnippetId && (snippetLoading || projectLoading || !project || !activeSnippet) && (
							<Spin />
						)}
						{activeId && selectedSnippetId && !snippetLoading && !projectLoading && project && activeSnippet && (
							<SqlEditor
								key={activeSnippet.id}
								ref={sqlEditorRef}
								dialect={project.dialect}
								schema={project.schema}
								value={activeSnippet.content}
								onChange={handleContentChange}
							/>
						)}
					</div>
					<div className="quick-sql-schema-resizer" onMouseDown={handleSchemaResizeStart} />
					<div className="quick-sql-schema" style={{height: schemaHeight}}>
						{!project && <Empty description="请选择项目" />}
						{project && (
							<SchemaPanel
								key={`${project.id}:${projectRevision}`}
								project={project}
								onProjectUpdate={setProject}
							/>
						)}
					</div>
				</Flex>
			</Flex>

			<CreateProjectModal
				open={createOpen}
				submitting={creating}
				onCancel={() => setCreateOpen(false)}
				onSubmit={submitCreate}
			/>

			<EditConnectionModal
				open={editingConnection != null}
				project={editingConnection}
				submitting={editingConnectionSubmitting}
				onCancel={() => setEditingConnection(null)}
				onSubmit={submitEditConnection}
			/>

			<FillParamsModal
				open={paramModalOpen}
				params={activeSnippet ? uniqueParams(activeSnippet.content) : []}
				initialValues={activeSnippet ? loadParamValues(activeSnippet.id) : {}}
				onCancel={() => setParamModalOpen(false)}
				onOk={handleCopyWithParams}
			/>
		</div>
	);
}
