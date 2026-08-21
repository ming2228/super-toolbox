import {useEffect, useState} from "react";
import {Button, Checkbox, message, Modal, Space, Spin, Tree, Typography} from "antd";
import type {DataNode} from "antd/es/tree";
import {FolderOutlined, FileOutlined} from "@ant-design/icons";
import {getDirectoryTree, type TreeNode} from "../../http/localFiles.ts";

const {Text} = Typography;

export type FolderTreeSelectModalProps = {
	open: boolean;
	project: string;
	path: string;
	onCancel: () => void;
	onConfirm: (selectedFiles: string[]) => void;
};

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

	// 将后端 TreeNode 转换为 Ant Design DataNode
	const convertToDataNode = (node: TreeNode): DataNode => {
		const isDir = node.type === "dir";
		return {
			title: node.name,
			key: node.path,
			icon: isDir ? <FolderOutlined /> : <FileOutlined />,
			children: node.children?.map(convertToDataNode),
			isLeaf: !isDir
		};
	};

	// 加载目录树
	const loadTree = async () => {
		setLoading(true);
		try {
			const res = await getDirectoryTree(project, path);
			if (res.code === 200 && res.result) {
				const rootNode = convertToDataNode(res.result);
				setTreeData([rootNode]);
				// 默认展开根节点
				setExpandedKeys([res.result.path]);
			} else {
				message.error(res.message || "加载目录树失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "加载目录树失败");
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		if (open) {
			setCheckedKeys([]);
			setExpandedKeys([]);
			setTreeData([]);
			void loadTree();
		}
	}, [open, project, path]);

	// 递归收集所有文件路径
	const collectAllFiles = (nodes: DataNode[]): string[] => {
		const files: string[] = [];
		const traverse = (node: DataNode) => {
			if (node.isLeaf) {
				files.push(node.key as string);
			}
			if (node.children) {
				node.children.forEach(traverse);
			}
		};
		nodes.forEach(traverse);
		return files;
	};

	// 全选/取消全选
	const handleSelectAll = (checked: boolean) => {
		if (checked) {
			const allFiles = collectAllFiles(treeData);
			setCheckedKeys(allFiles);
		} else {
			setCheckedKeys([]);
		}
	};

	// 确认选择
	const handleConfirm = () => {
		if (checkedKeys.length === 0) {
			message.warning("请至少选择一个文件");
			return;
		}
		// 只返回文件路径（过滤掉文件夹）
		const selectedFiles = checkedKeys.filter((key) => {
			const findNode = (nodes: DataNode[]): DataNode | null => {
				for (const node of nodes) {
					if (node.key === key) return node;
					if (node.children) {
						const found = findNode(node.children);
						if (found) return found;
					}
				}
				return null;
			};
			const node = findNode(treeData);
			return node?.isLeaf;
		}) as string[];

		onConfirm(selectedFiles);
	};

	const allFiles = collectAllFiles(treeData);
	const isAllSelected = allFiles.length > 0 && checkedKeys.length === allFiles.length;

	return (
		<Modal
			title="选择要下载的文件"
			open={open}
			onCancel={onCancel}
			width={600}
			footer={
				<Space>
					<Button onClick={onCancel}>取消</Button>
					<Button type="primary" onClick={handleConfirm} disabled={checkedKeys.length === 0}>
						确定 ({checkedKeys.length} 个文件)
					</Button>
				</Space>
			}
			destroyOnClose
		>
			<div style={{marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center"}}>
				<Text type="secondary">选择要打包下载的文件</Text>
				<Checkbox checked={isAllSelected} onChange={(e) => handleSelectAll(e.target.checked)}>
					全选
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
							treeData={treeData}
							checkedKeys={checkedKeys}
							expandedKeys={expandedKeys}
							onCheck={(checked) => {
								setCheckedKeys(checked as React.Key[]);
							}}
							onExpand={(expanded) => {
								setExpandedKeys(expanded);
							}}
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
		</Modal>
	);
}
