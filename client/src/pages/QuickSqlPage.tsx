import {useCallback, useEffect, useRef, useState} from "react";
import {Link} from "react-router-dom";
import {Button, Empty, Flex, Spin, Typography, message} from "antd";
import {ArrowLeftOutlined} from "@ant-design/icons";
import quickSql, {type SqlProjectCreateBody, type SqlProjectPublic, type SqlSnippet} from "../http/quickSql.ts";
import VaultUnlockModal from "../components/VaultUnlockModal.tsx";
import ProjectList from "../components/quickSql/ProjectList.tsx";
import CreateProjectModal from "../components/quickSql/CreateProjectModal.tsx";
import FileTreePanel from "../components/quickSql/FileTreePanel.tsx";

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

	const submitCreate = useCallback(async (body: SqlProjectCreateBody): Promise<boolean> => {
		setCreating(true);
		try {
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
	}, [refreshProjects]);

	const handleVaultUnlocked = useCallback(async () => {
		setVaultUnlockOpen(false);
		const pending = pendingCreateBodyRef.current;
		pendingCreateBodyRef.current = null;
		if (pending) await submitCreate(pending);
	}, [submitCreate]);

	const handleDeleteProject = useCallback(async (id: string) => {
		setDeletingId(id);
		try {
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
	}, [activeId, refreshProjects]);

	const handleSelectProject = useCallback((id: string) => {
		setActiveId(id);
		setSelectedSnippetId(null);
	}, []);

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
						onSelectSnippet={setSelectedSnippetId}
					/>
				</div>
				<Flex vertical className="flex-1" style={{minHeight: 0}}>
					<div className="flex-1 quick-sql-editor-placeholder">
						{!activeId && <Empty description="请选择项目" />}
						{activeId && !selectedSnippetId && <Empty description="请选择 SQL 文件" />}
						{activeId && selectedSnippetId && (
							snippetLoading ? (
								<Spin />
							) : (
								<div className="quick-sql-editor-placeholder-content">
									<Typography.Text strong>{activeSnippet?.name}</Typography.Text>
									<pre>{activeSnippet?.content}</pre>
								</div>
							)
						)}
					</div>
					<div className="quick-sql-schema">表结构</div>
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
