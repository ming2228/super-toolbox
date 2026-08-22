import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {Button, Checkbox, message, Modal, Space, Spin, Tree, Typography} from "antd";
import type {DataNode} from "antd/es/tree";
import {FolderOutlined, FileOutlined} from "@ant-design/icons";
import localFilesApi, {type SelectedItem} from "../../http/localFiles.ts";

const {Text} = Typography;

export type FolderTreeSelectModalProps = {
	open: boolean;
	project: string;
	path: string;
	onCancel: () => void;
	onConfirm: (selectedItems: SelectedItem[]) => void;
};

/** Server-side TreeNode with optional lazy-load hint */
type ServerNode = AppClient.TreeNode;

export default function FolderTreeSelectModal({
	open,
	project,
	path,
	onCancel,
	onConfirm
}: FolderTreeSelectModalProps) {
	const [loading, setLoading] = useState(false);
	const [treeData, setTreeData] = useState<DataNode[]>([]);
	const [checkedKeys, setCheckedKeys] = useState<React.Key[]>([]);
	const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
	const [loadedKeys, setLoadedKeys] = useState<React.Key[]>([]);
	/** Tracks the root path's full key (project-relative) so we can detect when a selected dir is the root */
	const [rootKey, setRootKey] = useState<string>("");
	const loadedKeysRef = useRef<React.Key[]>([]);
	loadedKeysRef.current = loadedKeys;

	// 将后端 TreeNode 转换为 Ant Design DataNode
	const convertToDataNode = (node: ServerNode): DataNode => {
		const isDir = node.type === "dir";
		// 关键：懒加载模式下，目录节点的 children 必须为 undefined，
		// 这样 AntD 才会调用 loadData 来加载子节点。
		// 已加载过的子节点会在 expand 时通过 updateNodeChildren 注入。
		return {
			title: node.title,
			key: node.key,
			icon: isDir ? <FolderOutlined /> : <FileOutlined />,
			children: node.children?.map(convertToDataNode),
			isLeaf: !isDir
		};
	};

	// 加载根目录（只加载一层）
	const loadTree = useCallback(async () => {
		setLoading(true);
		try {
			const res = await localFilesApi.getDirectoryTree(project, path);
			if (res.code === 200 && res.result?.tree) {
				const rootNode = convertToDataNode(res.result.tree);
				setTreeData([rootNode]);
				setRootKey(rootNode.key as string);

				// Default expand: root + all direct child directories
				const firstLevelKeys: React.Key[] = [rootNode.key as string];
				if (rootNode.children) {
					for (const child of rootNode.children) {
						if (!child.isLeaf) firstLevelKeys.push(child.key);
					}
				}
				setExpandedKeys(firstLevelKeys);

				// Default select all already-loaded nodes (root + direct children)
				const initialChecked: React.Key[] = [rootNode.key as string];
				if (rootNode.children) {
					for (const child of rootNode.children) {
						initialChecked.push(child.key as React.Key);
					}
				}
				setCheckedKeys(initialChecked);
				setLoadedKeys([]);
			} else {
				message.error(res.message || "加载目录树失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "加载目录树失败");
		} finally {
			setLoading(false);
		}
	}, [project, path]);

	useEffect(() => {
		if (open) {
			setCheckedKeys([]);
			setExpandedKeys([]);
			setTreeData([]);
			setLoadedKeys([]);
			setRootKey("");
			void loadTree();
		}
	}, [open, loadTree]);

	// 懒加载：展开某个目录节点时，加载它的直接子节点
	const onLoadData = useCallback(
		async (treeNode: DataNode) => {
			const {key, children} = treeNode;
			if (loadedKeysRef.current.includes(key as React.Key)) {
				// Already loaded
				return Promise.resolve();
			}
			if (children !== undefined) {
				// Has inline children (shouldn't happen for dirs in lazy mode, but be safe)
				setLoadedKeys((prev) => [...prev, key as React.Key]);
				return Promise.resolve();
			}
			try {
				const res = await localFilesApi.getDirectoryTreeChildren(project, key as string);
				if (res.code === 200 && res.result?.children) {
					const newChildren = res.result.children.map(convertToDataNode);
					setTreeData((prev) => updateNodeChildren(prev, key as string, newChildren));
					setLoadedKeys((prev) => [...prev, key as React.Key]);

					// 如果父节点（被展开的目录）当前是勾选状态，自动勾选新加载的子节点
					// 这样用户展开目录时不需要重复勾选
					const parentKey = key as React.Key;
					setCheckedKeys((prev) => {
						if (!prev.includes(parentKey)) return prev;
						const existing = new Set(prev);
						for (const child of res.result!.children) {
							existing.add(child.key as React.Key);
						}
						return [...existing];
					});
				} else {
					message.error(res.message || "加载子目录失败");
				}
			} catch (e) {
				message.error(e instanceof Error ? e.message : "加载子目录失败");
			} finally {
			}
		},
		[project]
	);

	// 全选/取消全选（仅作用于当前已加载的节点）
	const handleSelectAllLoaded = (checked: boolean) => {
		if (checked) {
			const allLoaded = collectAllKeys(treeData);
			setCheckedKeys(allLoaded);
		} else {
			setCheckedKeys([]);
		}
	};

	// 一键展开所有已加载的目录
	const handleExpandAll = () => {
		setExpandedKeys(collectAllKeys(treeData));
	};

	// 一键收起
	const handleCollapseAll = () => {
		setExpandedKeys([]);
	};

	// 智能去重：如果某个目录被勾选，则移除其下已勾选的文件/子目录
	const deduplicateItems = (keys: React.Key[]): SelectedItem[] => {
		const allNodes = new Map<string, DataNode>();
		const collectNodes = (nodes: DataNode[]) => {
			for (const n of nodes) {
				allNodes.set(n.key as string, n);
				if (n.children) collectNodes(n.children);
			}
		};
		collectNodes(treeData);

		const findNode = (nodes: DataNode[], key: string): DataNode | null => {
			for (const n of nodes) {
				if (n.key === key) return n;
				if (n.children) {
					const found = findNode(n.children, key);
					if (found) return found;
				}
			}
			return null;
		};

		const dirPaths = keys
			.map((k) => String(k))
			.filter((k) => {
				const node = allNodes.get(k) ?? findNode(treeData, k);
				return node && !node.isLeaf;
			});

		const result: SelectedItem[] = [];
		for (const key of keys) {
			const k = String(key);
			const node = allNodes.get(k) ?? findNode(treeData, k);
			if (!node) continue;
			// Check if this key is covered by an ancestor directory that's selected
			const covered = dirPaths.some(
				(dirPath) => k === dirPath || k.startsWith(dirPath + "/")
			);
			if (covered && !dirPaths.includes(k)) continue;
			if (node.isLeaf) {
				result.push({type: "file", path: k});
			} else {
				result.push({type: "dir", path: k});
			}
		}
		return result;
	};

	// 确认选择
	const handleConfirm = () => {
		if (checkedKeys.length === 0) {
			message.warning("请至少选择一个文件或目录");
			return;
		}
		const selectedItems = deduplicateItems(checkedKeys);
		if (selectedItems.length === 0) {
			message.warning("请至少选择一个文件或目录");
			return;
		}
		onConfirm(selectedItems);
	};

	const allKeys = useMemo(() => collectAllKeys(treeData), [treeData]);
	const isAllSelected = allKeys.length > 0 && checkedKeys.length === allKeys.length;

	return (
		<Modal
			title="选择要下载的文件或目录"
			open={open}
			onCancel={onCancel}
			width={700}
			footer={
				<Space>
					<Button onClick={onCancel}>取消</Button>
					<Button type="primary" onClick={handleConfirm} disabled={checkedKeys.length === 0}>
						确定
					</Button>
				</Space>
			}
			destroyOnClose
		>
			<div
				style={{
					marginBottom: 12,
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center"
				}}
			>
				<Space>
					<Button size="small" onClick={handleExpandAll}>
						展开已加载
					</Button>
					<Button size="small" onClick={handleCollapseAll}>
						一键收起
					</Button>
				</Space>
				<Checkbox
					checked={isAllSelected}
					onChange={(e) => handleSelectAllLoaded(e.target.checked)}
				>
					全选已加载
				</Checkbox>
			</div>

			<Spin spinning={loading}>
				<div
					style={{
						border: "1px solid #d9d9d9",
						borderRadius: 6,
						padding: 12,
						maxHeight: 500,
						overflowY: "auto"
					}}
				>
					{treeData.length > 0 ? (
						<Tree
							checkable
							showIcon
							checkStrictly={false}
							treeData={treeData}
							checkedKeys={checkedKeys}
							expandedKeys={expandedKeys}
							loadedKeys={loadedKeys}
							onCheck={(checked) => {
								setCheckedKeys(checked as React.Key[]);
							}}
							onExpand={(expanded) => {
								setExpandedKeys(expanded);
							}}
							loadData={onLoadData}
						/>
					) : (
						!loading && (
							<div style={{textAlign: "center", padding: "32px 0"}}>
								<Text type="secondary">暂无数据</Text>
							</div>
						)
					)}
				</div>
			</Spin>

			<div style={{marginTop: 8, color: "#999", fontSize: 12}}>
				提示：默认全选已加载的目录与文件；展开新目录会自动勾选其子项。
				{rootKey && ` 当前根：${rootKey || "/"}`}
			</div>
		</Modal>
	);
}

// 递归收集所有节点的 key（只收集已加载的）
function collectAllKeys(nodes: DataNode[]): string[] {
	const keys: string[] = [];
	const traverse = (node: DataNode) => {
		keys.push(node.key as string);
		if (node.children && node.children.length > 0) {
			node.children.forEach(traverse);
		}
	};
	nodes.forEach(traverse);
	return keys;
}

// 不可变更新：替换指定 key 节点的 children
function updateNodeChildren(
	nodes: DataNode[],
	key: string,
	children: DataNode[]
): DataNode[] {
	return nodes.map((node) => {
		if (node.key === key) {
			return {...node, children};
		}
		if (node.children) {
			return {...node, children: updateNodeChildren(node.children, key, children)};
		}
		return node;
	});
}