import {
	memo, useCallback, useEffect, useMemo, useRef, useState,
	type CSSProperties, type KeyboardEvent, type ReactNode
} from "react";
import {
	ApartmentOutlined, ArrowLeftOutlined, ArrowRightOutlined, CommentOutlined,
	DeleteOutlined, DownOutlined, EditOutlined, EyeInvisibleOutlined, EyeOutlined, LeftOutlined, PlusOutlined, RightOutlined
} from "@ant-design/icons";
import {Button, Modal, Space, Tooltip, type MenuProps} from "antd";
import {
	Background, Controls, Handle, Position, ReactFlow, ViewportPortal,
	type Edge, type Node, type NodeProps, type NodeTypes, type OnNodesChange, type ReactFlowInstance, type XYPosition
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
	addMindMapTopic, layoutMindMap, mindMapTopicSize, MIND_MAP_MAX_NODES,
	removeMindMapBranch, type AddMindMapTopicOptions, type MindMapSide, type MindMapTopic
} from "../../../shared/mindMap.ts";
import {newDiagramId} from "../../../shared/diagram.ts";
import {DiagramNodeText, editDiagramNodes, newDiagramComment, type TopicEdit, type TopicField, type TopicTextData} from "./DiagramNodeText.tsx";
import DiagramContextMenu from "./DiagramContextMenu.tsx";
import {openDiagramPosition, separateDiagramNodes} from "../utils/diagramPlacement.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {snapMindMapPosition, type MindMapGuide} from "../utils/mindMapSnap.ts";

const branchColors = ["#5ad4ce", "#86a5ff", "#cf9aff", "#f1ae68", "#7cdb99", "#ef93ad"];
const origin: [number, number] = [0.5, 0.5];
const fitOptions = {padding: 0.22, maxZoom: 1.1};

type TopicData = TopicTextData & {
	color: string;
	direction: "left" | "right";
	root: boolean;
	hasChildren: boolean;
	collapsed: boolean;
	atLimit: boolean;
	onToggle: (id: string) => void;
	onAddChild: (id: string, anchor: HTMLElement, side?: MindMapSide) => void;
	onAddSibling: (id: string) => void;
};
type TopicNode = Node<TopicData, "topic">;
type DragState = {id: string; position: XYPosition; guide?: MindMapGuide};
type TopicMenuPlacement = {id: string; x: number; y: number; sidesOnly?: boolean};
type UpdateTopics = (update: (topics: MindMapTopic[]) => MindMapTopic[]) => void;

function FoldIcon({collapsed, direction}: {collapsed?: boolean; direction: TopicData["direction"]}) {
	if (!collapsed) return <DownOutlined />;
	return direction === "left" ? <LeftOutlined /> : <RightOutlined />;
}

const MindMapTopicNode = memo(function MindMapTopicNode({id, data, selected}: NodeProps<TopicNode>) {
	const nodeClass = `mind-map-topic${data.root ? " is-root" : ""}${selected ? " is-selected" : ""}`;
	const outward = data.direction === "left" ? Position.Left : Position.Right;
	const inward = data.direction === "left" ? Position.Right : Position.Left;
	const {comments} = data;
	return (
		<div className={nodeClass} style={{"--mind-map-color": data.color, minHeight: mindMapTopicSize(data.root).height} as CSSProperties}
			onDoubleClick={() => data.onEdit(id)}>
			{data.root
				? <Handle id="left" type="source" position={Position.Left} isConnectable={false} className="mind-map-handle" />
				: <Handle id="in" type="target" position={inward} isConnectable={false} className="mind-map-handle" />}
			<Handle id={data.direction} type="source" position={outward} isConnectable={false} className="mind-map-handle" />
			<DiagramNodeText id={id} data={data} />
			{data.hasChildren && !data.root && (
				<button
					className={`mind-map-fold nodrag nopan is-${data.direction}`}
					type="button"
					aria-expanded={!data.collapsed}
					aria-label={`${data.collapsed ? "展开" : "折叠"} ${data.label}`}
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						data.onToggle(id);
					}}
				>
					<FoldIcon collapsed={data.collapsed} direction={data.direction} />
				</button>
			)}
			{!data.editing && !data.root && (
				<button
					type="button" className="mind-map-quick-add is-sibling nodrag nopan"
					aria-label={`添加同级节点 ${data.label}`} title="添加同级节点" disabled={data.atLimit}
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						data.onAddSibling(id);
					}}
				>
					<PlusOutlined />
				</button>
			)}
			{!data.editing && (
				<button type="button" className={`mind-map-quick-add is-comment nodrag nopan${comments?.length ? " has-comment" : ""}`}
					aria-label={`新增评论 ${data.label}`} title="新增评论"
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						data.onEdit(id, "comment");
					}}>
					<CommentOutlined />
				</button>
			)}
			{!data.editing && (data.root ? ["left", "right"] as const : data.hasChildren ? [] : [data.direction]).map((side) => (
				<button
					key={side} type="button" className={`mind-map-quick-add is-child is-${side} nodrag nopan`}
					aria-label={data.root ? `添加${side === "left" ? "左" : "右"}侧子节点 ${data.label}` : `添加子节点 ${data.label}`}
					title={data.root ? `添加${side === "left" ? "左" : "右"}侧子节点` : "添加子节点"} disabled={data.atLimit}
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						data.onAddChild(id, event.currentTarget, data.root ? side : undefined);
					}}
				>
					<PlusOutlined />
				</button>
			))}
		</div>
	);
});
const nodeTypes = {topic: MindMapTopicNode} satisfies NodeTypes;
const topicSize = (topic: ReturnType<typeof layoutMindMap>[number]) => ({
	width: mindMapTopicSize(topic.parentId === null).width, height: topic.height
});

export default function MindMapCanvas({topics, updateTopics, showComments, onToggleComments, saveStatus}: {
	topics: MindMapTopic[];
	updateTopics: UpdateTopics;
	showComments: boolean;
	onToggleComments: () => void;
	saveStatus: ReactNode;
}) {
	const active = useKeepAliveActive();
	const rootId = topics.find(({parentId}) => parentId === null)!.id;
	const [selectedId, setSelectedId] = useState<string | null>(rootId);
	const [editing, setEditing] = useState<TopicEdit | null>(null);
	const [heights, setHeights] = useState(() => new Map<string, number>());
	const [drag, setDrag] = useState<DragState>();
	const [fitRevision, setFitRevision] = useState(0);
	const [revealId, setRevealId] = useState<string | null>(null);
	const [contextMenu, setContextMenu] = useState<TopicMenuPlacement | null>(null);
	const [deleteId, setDeleteId] = useState<string | null>(null);
	const flowRef = useRef<ReactFlowInstance<TopicNode> | null>(null);
	const canvasRef = useRef<HTMLDivElement>(null);
	const draggingId = useRef<string | undefined>(undefined);
	const initialFitDone = useRef(false);
	const selected = topics.find(({id}) => id === selectedId);
	const deleteTopic = topics.find(({id}) => id === deleteId);
	const atLimit = topics.length >= MIND_MAP_MAX_NODES;
	const closeMenu = useCallback(() => setContextMenu(null), []);

	useEffect(() => {
		if (!active) {
			setContextMenu(null);
			setDeleteId(null);
		}
	}, [active]);

	const restingLayout = useMemo(() => separateDiagramNodes(layoutMindMap(topics, undefined, heights), topicSize, true), [topics, heights]);
	const layout = drag ? layoutMindMap(topics, drag, heights) : restingLayout;

	useEffect(() => {
		if (initialFitDone.current || !active || !restingLayout.every(({id}) => heights.has(id))) return;
		const frame = requestAnimationFrame(() => {
			if (flowRef.current) {
				initialFitDone.current = true;
				void flowRef.current.fitView(fitOptions);
			}
		});
		return () => cancelAnimationFrame(frame);
	}, [active, heights, restingLayout]);

	useEffect(() => {
		if (!fitRevision) return;
		const frame = requestAnimationFrame(() => void flowRef.current?.fitView({...fitOptions, duration: 200}));
		return () => cancelAnimationFrame(frame);
	}, [fitRevision]);

	useEffect(() => {
		if (!revealId) return;
		const topic = layout.find(({id}) => id === revealId);
		const flow = flowRef.current;
		const canvas = canvasRef.current;
		if (!topic || !flow || !canvas) return;
		const screen = flow.flowToScreenPosition(topic.position);
		const bounds = canvas.getBoundingClientRect();
		if (screen.x < bounds.left + 110 || screen.x > bounds.right - 110 ||
			screen.y < bounds.top + 40 || screen.y > bounds.bottom - 40) {
			void flow.setCenter(topic.position.x, topic.position.y, {zoom: Math.max(0.8, flow.getZoom())});
		}
		setRevealId(null);
	}, [layout, revealId]);

	const edit = (id: string, field: TopicField = "label", commentId?: string) => {
		setSelectedId(id);
		setEditing({id, field, commentId});
	};

	const closeEditor = (edit: TopicEdit) => {
		setEditing((current) => current === edit ? null : current);
	};

	const saveField = (edit: TopicEdit, text: string) => {
		const value = text.trim();
		const appended = newDiagramComment(edit, value);
		updateTopics((current) => editDiagramNodes(current, edit, value, appended));
		closeEditor(edit);
	};

	const toggle = (id: string) => {
		updateTopics((current) => current.map((topic) => topic.id === id ? {...topic, collapsed: !topic.collapsed} : topic));
		setSelectedId(id);
	};

	const add = (parentId: string, options?: AddMindMapTopicOptions) => {
		if (atLimit) return;
		let id = newDiagramId();
		while (topics.some((topic) => topic.id === id)) id = newDiagramId();
		updateTopics((current) => addMindMapTopic(current, parentId, id, options));
		edit(id);
		setRevealId(id);
	};

	const addSibling = (id: string) => {
		const topic = topics.find((item) => item.id === id);
		if (topic?.parentId) add(topic.parentId, {afterId: id});
	};

	const openMenu = (id: string, x: number, y: number, sidesOnly = false) => {
		setSelectedId(id);
		setContextMenu({id, x, y, sidesOnly});
	};

	const topicElement = (id: string) =>
		canvasRef.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);

	const addChild = (id: string, anchor?: HTMLElement, side?: MindMapSide) => {
		if (atLimit) return;
		if (side) {
			add(id, {side});
			return;
		}
		if (id === rootId) {
			const bounds = (anchor ?? topicElement(id))?.getBoundingClientRect();
			if (bounds) openMenu(id, bounds.left, bounds.bottom, true);
		} else {
			add(id);
		}
	};

	const remove = (topic: MindMapTopic) => {
		if (!topic.parentId) return;
		updateTopics((current) => removeMindMapBranch(current, topic.id));
		setSelectedId(topic.parentId);
		setEditing(null);
		setDeleteId(null);
	};

	const onNodesChange: OnNodesChange<TopicNode> = (changes) => {
		const dimensions = changes.getByType("dimensions");
		if (dimensions.length) setHeights((previous) => {
			let next = previous;
			for (const {id, dimensions: size} of dimensions) {
				if (!size?.height || next.get(id) === size.height) continue;
				if (next === previous) next = new Map(previous);
				next.set(id, size.height);
			}
			return next;
		});
		const selection = changes.getByType("select").find((change) => change.selected);
		if (selection) setSelectedId(selection.id);
		const moving = changes.getByType("position").find((change) => change.position);
		if (!moving?.position) return;
		if (moving.dragging) draggingId.current = moving.id;
		const preview = draggingId.current === moving.id
			? snapMindMapPosition(restingLayout, moving.id, moving.position, flowRef.current?.getZoom() ?? 1)
			: {position: moving.position};
		if (moving.dragging) {
			setDrag({id: moving.id, ...preview});
		} else {
			draggingId.current = undefined;
			savePosition(moving.id, preview.position);
		}
	};

	const savePosition = (id: string, position: XYPosition) => {
		updateTopics((current) => {
			const entry = layoutMindMap(current, undefined, heights).find((topic) => topic.id === id);
			if (!entry) return current;
			const movedBranch = new Set([id]);
			for (const topic of restingLayout) {
				if (topic.parentId && movedBranch.has(topic.parentId)) movedBranch.add(topic.id);
			}
			const stationary = restingLayout.filter((topic) => !movedBranch.has(topic.id))
				.map((topic) => ({...topicSize(topic), position: topic.position}));
			const free = openDiagramPosition(position, topicSize(entry), stationary, true);
			const dx = free.x - entry.position.x;
			const dy = free.y - entry.position.y;
			if (!dx && !dy) return current;
			return current.map((topic) => topic.id === id ? {...topic, offset: {
				x: (topic.offset?.x ?? 0) + dx, y: (topic.offset?.y ?? 0) + dy
			}} : topic);
		});
		setDrag(undefined);
	};

	const arrange = () => {
		updateTopics((current) => current.map((topic) => topic.offset ? {...topic, offset: undefined} : topic));
		setFitRevision((value) => value + 1);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (contextMenu || (event.target instanceof HTMLElement && event.target.closest("input, textarea, button"))) return;
		const id = selectedId ?? rootId;
		if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
			const bounds = topicElement(id)?.getBoundingClientRect();
			if (bounds) {
				event.preventDefault();
				openMenu(id, bounds.left, bounds.bottom);
			}
		}
		if (event.key === "F2" && selected) {
			event.preventDefault();
			edit(selected.id);
		}
		if (event.altKey && event.key === "Enter") {
			event.preventDefault();
			addChild(id);
		}
	};

	const nodes: TopicNode[] = layout.map((topic) => {
		const root = topic.parentId === null;
		const {width} = mindMapTopicSize(root);
		const height = heights.get(topic.id);
		return {
			id: topic.id, type: "topic", position: topic.position, selected: topic.id === selectedId,
			width, measured: height === undefined ? undefined : {width, height},
			draggable: topic.id !== editing?.id, connectable: false, ariaLabel: topic.label,
			data: {
				label: topic.label, comments: topic.comments, showComments,
				color: branchColors[topic.branch % branchColors.length] ?? "#6ed9d2",
				root, direction: topic.direction, hasChildren: topic.hasChildren,
				collapsed: Boolean(topic.collapsed), editing: topic.id === editing?.id ? editing : undefined,
				atLimit,
				onEdit: edit, onSave: saveField, onCancel: closeEditor, onToggle: toggle, onAddChild: addChild, onAddSibling: addSibling
			}
		};
	});
	const edges: Edge[] = layout.flatMap(({id, parentId, branch, direction}) => parentId ? [{
		id, source: parentId, target: id, sourceHandle: direction, targetHandle: "in",
		type: "default", selectable: false, focusable: false,
		style: {stroke: branchColors[branch % branchColors.length], strokeWidth: 2, opacity: 0.75}
	}] : []);

	const menuTopic = contextMenu && layout.find(({id}) => id === contextMenu.id);
	const rootActions: MenuProps["items"] = [
		{key: "left", icon: <ArrowLeftOutlined />, label: "添加左侧子节点", disabled: atLimit},
		{key: "right", icon: <ArrowRightOutlined />, label: "添加右侧子节点", disabled: atLimit}
	];
	const menuItems: MenuProps["items"] = !menuTopic || !contextMenu ? [] : [
		...(menuTopic.parentId ? [
			{key: "child", icon: <PlusOutlined />, label: "添加子节点", disabled: atLimit},
			{key: "sibling", icon: <PlusOutlined />, label: "添加同级节点", disabled: atLimit}
		] : rootActions),
		...(contextMenu.sidesOnly ? [] : [
			{key: "edit", icon: <EditOutlined />, label: "编辑节点"},
			{key: "comment", icon: <CommentOutlined />, label: "新增评论"},
			...(menuTopic.parentId && menuTopic.hasChildren ? [
				{key: "fold", icon: <FoldIcon collapsed={menuTopic.collapsed} direction={menuTopic.direction} />,
					label: menuTopic.collapsed ? "展开分支" : "折叠分支"}
			] : []),
			...(menuTopic.parentId ? [{key: "delete", icon: <DeleteOutlined />, label: "删除分支", danger: true}] : [])
		])
	];

	const selectMenuAction = (action: string) => {
		if (!menuTopic) return;
		closeMenu();
		const {id} = menuTopic;
		switch (action) {
			case "left":
			case "right": add(id, {side: action}); break;
			case "child": add(id); break;
			case "sibling": addSibling(id); break;
			case "edit": edit(id); break;
			case "comment": edit(id, "comment"); break;
			case "fold": toggle(id); break;
			case "delete": setDeleteId(id); break;
		}
	};

	return (
		<div className="mind-map-editor" onKeyDownCapture={handleKeyDown}>
			<div className="mind-map-toolbar">
				<Space wrap size={6}>
					<Tooltip title="Alt + Enter">
						<Button type="primary" icon={<PlusOutlined />} disabled={atLimit}
							onClick={(event) => addChild(selectedId ?? rootId, event.currentTarget)}>添加子节点</Button>
					</Tooltip>
					<Button disabled={atLimit || !selected?.parentId}
						onClick={() => selected && addSibling(selected.id)}>添加同级节点</Button>
					<Tooltip title="F2 或双击节点">
						<Button icon={<EditOutlined />} disabled={!selected} onClick={() => selected && edit(selected.id)}>编辑节点</Button>
					</Tooltip>
					<Button icon={<DeleteOutlined />} disabled={!selected?.parentId}
						onClick={() => selected && setDeleteId(selected.id)}>删除分支</Button>
					<Button icon={<ApartmentOutlined />} onClick={arrange}>整理布局</Button>
					<Button icon={showComments ? <EyeInvisibleOutlined /> : <EyeOutlined />} onClick={onToggleComments}>
						{showComments ? "隐藏评论" : "显示评论"}
					</Button>
				</Space>
				{saveStatus}
			</div>
			<div className="mind-map-canvas" ref={canvasRef}>
				<ReactFlow<TopicNode>
					nodes={nodes} edges={edges} nodeTypes={nodeTypes} nodeOrigin={origin}
					onInit={(instance) => {flowRef.current = instance;}}
					onNodesChange={onNodesChange}
					onNodeClick={(_event, node) => setSelectedId(node.id)}
					onNodeContextMenu={(event, node) => {
						event.preventDefault();
						openMenu(node.id, event.clientX, event.clientY);
					}}
					onPaneClick={() => {
						closeMenu();
						setSelectedId(null);
					}}
					onMoveStart={closeMenu}
					nodesConnectable={false} selectNodesOnDrag deleteKeyCode={null} multiSelectionKeyCode={null}
					minZoom={0.15} maxZoom={2.2} fitView fitViewOptions={fitOptions}
					proOptions={{hideAttribution: true}}
				>
					<Background gap={24} size={1} color="#293341" bgColor="#10151c" />
					{drag?.guide && <ViewportPortal>
						<div aria-hidden="true" className="mind-map-alignment-guide"
							style={{left: drag.guide.x, top: drag.guide.top, height: drag.guide.bottom - drag.guide.top}} />
					</ViewportPortal>}
					<Controls showInteractive={false} fitViewOptions={fitOptions} aria-label="画布缩放控制" />
				</ReactFlow>
			</div>
			{active && contextMenu && menuTopic && <DiagramContextMenu label="脑图节点菜单" placement={contextMenu} items={menuItems}
				onSelect={selectMenuAction} onClose={closeMenu} />}
			<Modal open={active && Boolean(deleteTopic?.parentId)} title={`删除「${deleteTopic?.label ?? ""}」及其子节点？`}
				okText="删除" cancelText="取消" okButtonProps={{danger: true}}
				onOk={() => deleteTopic && remove(deleteTopic)} onCancel={() => setDeleteId(null)} />
		</div>
	);
}
