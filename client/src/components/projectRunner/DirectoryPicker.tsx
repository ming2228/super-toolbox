import {useEffect, useState, type Key} from "react";
import {Button, Flex, Modal, Spin, Tree, Typography, type TreeDataNode} from "antd";
import {runner} from "../../http/projectRunner";

type DirectoryNode = TreeDataNode & {path: string};
type Entry = {name: string; path: string};
type Level = {entries: Entry[]} | {error: string} | "loading";

export default function DirectoryPicker({onCancel, onConfirm}: {
	onCancel: () => void;
	onConfirm: (path: string) => void;
}) {
	const [levels, setLevels] = useState<Record<string, Level>>({});
	const [expanded, setExpanded] = useState<Key[]>([]);
	const [selected, setSelected] = useState<{key: Key; path: string}>();

	async function load(path: string) {
		setLevels(previous => ({...previous, [path]: "loading"}));
		const response = await runner.browse(path);
		const level = response.success ? {entries: response.result} : {error: response.message};
		setLevels(previous => ({...previous, [path]: level}));
	}

	useEffect(() => {void load("");}, []);

	function nodes(path: string, branch: string): DirectoryNode[] {
		const level = levels[path];
		if (!level) return [];
		if (level === "loading" || "error" in level || !level.entries.length) {
			const title = level === "loading" ? <Spin size="small" /> : <>
				{"error" in level ? <Typography.Text type="danger">{level.error}</Typography.Text> :
					<Typography.Text type="secondary">{path ? "无子目录" : "暂无可选目录"}</Typography.Text>}
				<Button type="link" size="small" onClick={() => load(path)}>重试</Button>
			</>;
			return [{path, key: branch + "-status", title, selectable: false, isLeaf: true}];
		}
		// 主目录也能从磁盘根目录展开，同一路径在不同分支需使用不同的 key。
		return level.entries.map(({name, path}, index) => {
			const key = branch + "-" + index;
			return {key, title: name, path, isLeaf: false, children: expanded.includes(key) ? nodes(path, key) : undefined};
		});
	}

	return <Modal open title="选择服务端目录" onCancel={onCancel} cancelText="取消"
		okText="确认选择" okButtonProps={{disabled: !selected}} onOk={() => selected && onConfirm(selected.path)}>
		<Flex vertical gap={12} style={{marginTop: 16}}>
			<div style={{maxHeight: "50vh", overflow: "auto"}}>
				<Tree<DirectoryNode> blockNode treeData={nodes("", "root")} expandedKeys={expanded}
					selectedKeys={selected ? [selected.key] : []}
					onExpand={(keys, {expanded, node}) => {
						setExpanded(keys);
						if (expanded && !levels[node.path]) void load(node.path);
					}}
					onSelect={(_, {node}) => setSelected({key: node.key, path: node.path})} />
			</div>
			<Typography.Text style={{overflowWrap: "anywhere"}} type={selected ? undefined : "secondary"}>
				{selected?.path ?? "展开目录查看下一层，点击目录名选中。"}
			</Typography.Text>
		</Flex>
	</Modal>;
}
