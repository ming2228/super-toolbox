import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {Button, ConfigProvider, Empty, Form, Input, Menu, Modal, Popconfirm, Select, Space, Spin, Tree, message} from "antd";
import type {DataNode} from "antd/es/tree";
import type {DirectoryTreeProps} from "antd/es/tree/DirectoryTree";
import type {MenuProps} from "antd";
import {FileAddOutlined, FolderAddOutlined} from "@ant-design/icons";
import quickSql, {type SqlFolder, type SqlSnippetMeta} from "../../http/quickSql.ts";

const {DirectoryTree} = Tree;

type NodeKind = "folder" | "snippet";

function nodeKey(kind: NodeKind, id: string): string {
	return `${kind}:${id}`;
}

function parseKey(key: string): {kind: NodeKind; id: string} {
	const idx = key.indexOf(":");
	return {kind: key.slice(0, idx) as NodeKind, id: key.slice(idx + 1)};
}

type NameModalState =
	| {mode: "createFolder"; parentId: string | null}
	| {mode: "createSnippet"; folderId: string | null}
	| {mode: "renameFolder"; id: string; name: string}
	| {mode: "renameSnippet"; id: string; name: string};

const modalTitles: Record<NameModalState["mode"], string> = {
	createFolder: "新建文件夹",
	createSnippet: "新建 SQL",
	renameFolder: "重命名文件夹",
	renameSnippet: "重命名 SQL"
};

export type FileTreePanelProps = {
	projectId: string | null;
	selectedSnippetId: string | null;
	onSelectSnippet: (id: string | null) => void;
};

export default function FileTreePanel({projectId, selectedSnippetId, onSelectSnippet}: FileTreePanelProps) {
	const [folders, setFolders] = useState<SqlFolder[]>([]);
	const [snippets, setSnippets] = useState<SqlSnippetMeta[]>([]);
	const [loading, setLoading] = useState(false);
	const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
	const [contextFolderId, setContextFolderId] = useState<string | null>(null);

	const [nameModal, setNameModal] = useState<NameModalState | null>(null);
	const [nameModalSubmitting, setNameModalSubmitting] = useState(false);
	const [nameForm] = Form.useForm<{name: string; parentId: string | null}>();
	const [treeCtx, setTreeCtx] = useState<{
		x: number;
		y: number;
		kind: NodeKind;
		id: string;
		title: string;
	} | null>(null);
	const treeMenuRef = useRef<HTMLDivElement>(null);

	const fetchTree = useCallback(
		async (opts?: {silent?: boolean}) => {
			if (!projectId) {
				setFolders([]);
				setSnippets([]);
				return;
			}
			if (!opts?.silent) setLoading(true);
			try {
				const res = await quickSql.listTree(projectId);
				if (res.code === 200 && res.result) {
					setFolders(res.result.folders);
					setSnippets(res.result.snippets);
					if (!opts?.silent) {
						setExpandedKeys(res.result.folders.map((f) => nodeKey("folder", f.id)));
					}
					if (selectedSnippetId && !res.result.snippets.some((s) => s.id === selectedSnippetId)) {
						onSelectSnippet(null);
					}
				} else {
					message.error(res.message || "加载文件树失败");
				}
			} finally {
				if (!opts?.silent) setLoading(false);
			}
		},
		[projectId, selectedSnippetId, onSelectSnippet]
	);

	useEffect(() => {
		setContextFolderId(null);
		setTreeCtx(null);
		void fetchTree();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [projectId]);

	useEffect(() => {
		if (!treeCtx) return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (treeMenuRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest(".ant-popover")) return;
			setTreeCtx(null);
		};
		const timer = window.setTimeout(() => {
			document.addEventListener("pointerdown", onPointerDown, true);
		}, 0);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [treeCtx]);

	const folderParentMap = useMemo(() => new Map(folders.map((f) => [f.id, f.parentId])), [folders]);
	const snippetFolderMap = useMemo(() => new Map(snippets.map((s) => [s.id, s.folderId])), [snippets]);

	const openNameModal = (state: NameModalState) => {
		setTreeCtx(null);
		setNameModal(state);
		if (state.mode === "createFolder") {
			nameForm.setFieldsValue({name: "", parentId: state.parentId ?? "__root__"});
		} else if (state.mode === "createSnippet") {
			nameForm.setFieldsValue({name: "", parentId: state.folderId ?? "__root__"});
		} else {
			nameForm.setFieldsValue({name: state.name, parentId: "__root__"});
		}
	};

	const handleDelete = useCallback(
		async (kind: NodeKind, id: string) => {
			try {
				const res =
					kind === "folder" ? await quickSql.deleteFolder(id) : await quickSql.deleteSnippet(id);
				if (res.code === 200) {
					message.success("已删除");
					setTreeCtx(null);
					if (kind === "snippet" && id === selectedSnippetId) onSelectSnippet(null);
					if (contextFolderId === id) setContextFolderId(null);
					await fetchTree({silent: true});
				} else {
					message.error(res.message || "删除失败");
				}
			} catch (e) {
				message.error(e instanceof Error ? e.message : "删除失败");
			}
		},
		[selectedSnippetId, onSelectSnippet, contextFolderId, fetchTree]
	);

	const handleNameModalOk = async () => {
		if (!nameModal || !projectId) return;
		const values = await nameForm.validateFields();
		const {name} = values;
		const selectedParent = values.parentId === "__root__" ? null : values.parentId;
		setNameModalSubmitting(true);
		try {
			let res;
			switch (nameModal.mode) {
				case "createFolder":
					res = await quickSql.createFolder(projectId, {parentId: selectedParent, name});
					break;
				case "createSnippet":
					res = await quickSql.createSnippet(projectId, {folderId: selectedParent, name});
					break;
				case "renameFolder":
					res = await quickSql.updateFolder(nameModal.id, {name});
					break;
				case "renameSnippet":
					res = await quickSql.updateSnippet(nameModal.id, {name});
					break;
			}
			if (res.code === 200) {
				message.success("已保存");
				const created = nameModal.mode === "createSnippet" ? res.result : null;
				setNameModal(null);
				await fetchTree({silent: true});
				if (created) onSelectSnippet(created.id);
			} else {
				message.error(res.message || "操作失败");
			}
		} finally {
			setNameModalSubmitting(false);
		}
	};

	const handleSelect: DirectoryTreeProps<DataNode>["onSelect"] = (_keys, info) => {
		const {kind, id} = parseKey(String(info.node.key));
		if (kind === "folder") {
			setContextFolderId(id);
		} else {
			setContextFolderId(snippetFolderMap.get(id) ?? null);
			onSelectSnippet(id);
		}
	};

	const handleDrop: DirectoryTreeProps<DataNode>["onDrop"] = async (info) => {
		const drag = parseKey(String(info.dragNode.key));
		const drop = parseKey(String(info.node.key));
		let targetFolderId: string | null;
		if (drop.kind === "folder" && !info.dropToGap) {
			targetFolderId = drop.id;
		} else if (drop.kind === "folder") {
			targetFolderId = folderParentMap.get(drop.id) ?? null;
		} else {
			targetFolderId = snippetFolderMap.get(drop.id) ?? null;
		}
		try {
			const res =
				drag.kind === "folder"
					? await quickSql.updateFolder(drag.id, {parentId: targetFolderId})
					: await quickSql.updateSnippet(drag.id, {folderId: targetFolderId});
			if (res.code === 200) {
				await fetchTree({silent: true});
			} else {
				message.error(res.message || "移动失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "移动失败");
		}
	};

	const treeContextItems = (kind: NodeKind, id: string, title: string): MenuProps["items"] => [
		{
			key: "rename",
			label: "重命名",
			onClick: () =>
				openNameModal(
					kind === "folder"
						? {mode: "renameFolder", id, name: title}
						: {mode: "renameSnippet", id, name: title}
				)
		},
		{
			key: "delete",
			label: (
				<Popconfirm
					title={kind === "folder" ? "删除该文件夹及其所有内容？" : "删除该 SQL？"}
					okText="删除"
					cancelText="取消"
					okButtonProps={{danger: true}}
					onConfirm={() => void handleDelete(kind, id)}
				>
					<span className="tree-ctx-menu-delete" onClick={(e) => e.stopPropagation()}>删除</span>
				</Popconfirm>
			)
		}
	];

	const folderSelectOptions = useMemo(() => {
		const ROOT_VALUE = "__root__";
		const build = (
			parentId: string | null,
			depth: number,
			parentPath: string
		): {value: string; label: string; name: string; depth: number}[] => {
			const children = folders
				.filter((f) => f.parentId === parentId)
				.sort((a, b) => a.sortOrder - b.sortOrder);
			return children.flatMap((f) => {
				const path = parentPath ? `${parentPath} / ${f.name}` : f.name;
				return [
					{value: f.id, label: path, name: f.name, depth},
					...build(f.id, depth + 1, path)
				];
			});
		};
		return [{value: ROOT_VALUE, label: "根目录", name: "根目录", depth: 0}, ...build(null, 1, "")];
	}, [folders]);

	const treeData = useMemo<DataNode[]>(() => {
		const build = (parentId: string | null): DataNode[] => {
			const childFolders = folders
				.filter((f) => f.parentId === parentId)
				.sort((a, b) => a.sortOrder - b.sortOrder);
			const childSnippets = snippets
				.filter((s) => s.folderId === parentId)
				.sort((a, b) => a.sortOrder - b.sortOrder);
			return [
				...childFolders.map((f) => ({
					key: nodeKey("folder", f.id),
					title: f.name,
					isLeaf: false,
					children: build(f.id)
				})),
				...childSnippets.map((s) => ({
					key: nodeKey("snippet", s.id),
					title: s.name,
					isLeaf: true
				}))
			];
		};
		return build(null);
	}, [folders, snippets]);

	const selectedKeys = selectedSnippetId ? [nodeKey("snippet", selectedSnippetId)] : [];

	return (
		<div className="quick-sql-file-tree">
			<Space.Compact block style={{marginBottom: 8}}>
				<Button
					block
					icon={<FolderAddOutlined />}
					disabled={!projectId}
					onClick={() => openNameModal({mode: "createFolder", parentId: contextFolderId})}
				>
					文件夹
				</Button>
				<Button
					block
					icon={<FileAddOutlined />}
					disabled={!projectId}
					onClick={() => openNameModal({mode: "createSnippet", folderId: contextFolderId})}
				>
					SQL
				</Button>
			</Space.Compact>
			<div className="quick-sql-file-tree-scroll">
				{!projectId && <Empty description="请先选择项目" />}
				{projectId && loading && <Spin />}
				{projectId && !loading && treeData.length === 0 && <Empty description="暂无文件" />}
				{projectId && !loading && treeData.length > 0 && (
					<DirectoryTree
						treeData={treeData}
						draggable
						blockNode
						expandedKeys={expandedKeys}
						onExpand={(keys) => setExpandedKeys(keys.map(String))}
						selectedKeys={selectedKeys}
						onSelect={handleSelect}
						onDrop={(info) => void handleDrop(info)}
						onRightClick={({event, node}) => {
							const {kind, id} = parseKey(String(node.key));
							setTreeCtx({
								x: event.clientX,
								y: event.clientY,
								kind,
								id,
								title: String(node.title ?? "")
							});
						}}
					/>
				)}
			</div>

			{treeCtx
				? createPortal(
						<ConfigProvider getPopupContainer={() => document.body}>
							<div
								ref={treeMenuRef}
								className="quick-sql-tree-ctx"
								style={{left: treeCtx.x, top: treeCtx.y}}
								onContextMenu={(e) => e.preventDefault()}
							>
								<Menu
									selectable={false}
									items={treeContextItems(treeCtx.kind, treeCtx.id, treeCtx.title)}
									onClick={({key}) => {
										if (key !== "delete") setTreeCtx(null);
									}}
								/>
							</div>
						</ConfigProvider>,
						document.body
					)
				: null}

		<Modal
			title={nameModal ? modalTitles[nameModal.mode] : ""}
			open={nameModal != null}
			onCancel={() => setNameModal(null)}
			onOk={() => void handleNameModalOk()}
			okButtonProps={{loading: nameModalSubmitting}}
			destroyOnHidden
		>
			<Form form={nameForm} layout="vertical">
				<Form.Item name="name" label="名称" rules={[{required: true, message: "请输入名称"}]}>
					<Input maxLength={255} autoFocus />
				</Form.Item>
				{nameModal && (nameModal.mode === "createFolder" || nameModal.mode === "createSnippet") && (
					<Form.Item name="parentId" label="父文件夹">
						<Select
							options={folderSelectOptions}
							optionRender={(option) => (
								<span style={{paddingLeft: (option.data.depth ?? 0) * 16}}>
									{option.data.name}
								</span>
							)}
						/>
					</Form.Item>
				)}
			</Form>
		</Modal>
		</div>
	);
}
