import {useCallback, useEffect, useRef, useState} from "react";
import type {MouseEvent as ReactMouseEvent} from "react";
import {Link} from "react-router-dom";
import {Button, Empty, Flex, Spin, Typography, message} from "antd";
import {ArrowLeftOutlined} from "@ant-design/icons";
import quickSql, {
	type SqlProjectCreateBody,
	type SqlProjectDetail,
	type SqlProjectPublic,
	type SqlSnippet
} from "../http/quickSql.ts";
import VaultUnlockModal from "../components/VaultUnlockModal.tsx";
import ProjectList from "../components/quickSql/ProjectList.tsx";
import CreateProjectModal from "../components/quickSql/CreateProjectModal.tsx";
import FileTreePanel from "../components/quickSql/FileTreePanel.tsx";
import SqlEditor from "../components/quickSql/SqlEditor.tsx";
import SchemaPanel from "../components/quickSql/SchemaPanel.tsx";

const CONTENT_SAVE_DEBOUNCE_MS = 300;
const SCHEMA_PANEL_MIN_HEIGHT = 120;
const SCHEMA_PANEL_MAX_HEIGHT = 640;
const SCHEMA_PANEL_DEFAULT_HEIGHT = 220;

/** 后端 vault 未解锁/未设置密钥时抛出的错误均含这两个关键词之一 */
function isVaultLockedMessage(msg: string): boolean {
	return msg.includes("解锁") || msg.includes("密钥");
}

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

	const [schemaHeight, setSchemaHeight] = useState(SCHEMA_PANEL_DEFAULT_HEIGHT);

	const [createOpen, setCreateOpen] = useState(false);
	const [creating, setCreating] = useState(false);
	const [vaultUnlockOpen, setVaultUnlockOpen] = useState(false);
	const pendingCreateBodyRef = useRef<SqlProjectCreateBody | null>(null);

	const refreshProjects = useCallback(async () => {
		const res = await quickSql.listProjects();
		if (res.code === 200 && res.result) {
			setProjects(res.result);
			return res.result;
		}
		return [];
	}, []);

	useEffect(() => {
		void (async () => {
			const list = await refreshProjects();
			try {
				const res = await quickSql.getActive();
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
				setProjectsLoading(false);
				setActiveRestored(true);
			}
		})();
	}, [refreshProjects]);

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
	}, [activeId]);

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
		try {
			const res = await quickSql.updateSnippet(pending.snippetId, {content: pending.content});
			if (res.code !== 200) {
				message.error(res.message || "保存失败");
				if (pendingSaveRef.current == null) pendingSaveRef.current = pending;
				return false;
			}
			return true;
		} catch (e) {
			message.error(e instanceof Error ? e.message : "保存失败");
			if (pendingSaveRef.current == null) pendingSaveRef.current = pending;
			return false;
		}
	}, []);

	useEffect(() => {
		return () => {
			void flushPendingSave();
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

	const handleContentChange = useCallback(
		(content: string) => {
			const snippetId = selectedSnippetId;
			if (!snippetId) return;
			setActiveSnippet((prev) => (prev && prev.id === snippetId ? {...prev, content} : prev));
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
			const res = await quickSql.createProject(body);
			if (res.code === 200 && res.result) {
				const ok = await flushPendingSave();
				if (!ok) return false;
				message.success("项目已创建");
				await refreshProjects();
				setActiveId(res.result.id);
				setSelectedSnippetId(null);
				setCreateOpen(false);
				return true;
			}
			const msg = res.message || "创建失败";
			if (isVaultLockedMessage(msg)) {
				pendingCreateBodyRef.current = body;
				setVaultUnlockOpen(true);
			} else {
				message.error(msg);
			}
			return false;
		} finally {
			setCreating(false);
		}
	}, [refreshProjects, flushPendingSave]);

	const handleVaultUnlocked = useCallback(async () => {
		setVaultUnlockOpen(false);
		const pending = pendingCreateBodyRef.current;
		pendingCreateBodyRef.current = null;
		if (pending) await submitCreate(pending);
	}, [submitCreate]);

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
			<header className="quick-sql-page-header">
				<Flex align="center" gap="middle">
					<Link to="/">
						<Button icon={<ArrowLeftOutlined />}>返回</Button>
					</Link>
					<Typography.Title level={4} style={{margin: 0}}>
						快速 SQL
					</Typography.Title>
				</Flex>
			</header>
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
					/>
				</div>
				<div className="quick-sql-col-tree">
					<FileTreePanel
						projectId={activeId || null}
						selectedSnippetId={selectedSnippetId}
						onSelectSnippet={(id) => void selectSnippet(id)}
					/>
				</div>
				<Flex vertical className="flex-1" style={{minHeight: 0}}>
					<div className="flex-1 quick-sql-editor-container">
						{!activeId && <Empty description="请选择项目" />}
						{activeId && !selectedSnippetId && <Empty description="新建或选择一条 SQL" />}
						{activeId && selectedSnippetId && (snippetLoading || projectLoading || !project || !activeSnippet) && (
							<Spin />
						)}
						{activeId && selectedSnippetId && !snippetLoading && !projectLoading && project && activeSnippet && (
							<SqlEditor
								key={activeSnippet.id}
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
							<SchemaPanel key={project.id} project={project} onProjectUpdate={setProject} />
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

			<VaultUnlockModal
				open={vaultUnlockOpen}
				onCancel={() => {
					setVaultUnlockOpen(false);
					pendingCreateBodyRef.current = null;
				}}
				onUnlocked={() => void handleVaultUnlocked()}
			/>
		</div>
	);
}
