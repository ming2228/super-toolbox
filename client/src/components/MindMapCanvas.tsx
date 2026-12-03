import {memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent} from "react";
import {createPortal} from "react-dom";
import {
	ApartmentOutlined, ArrowLeftOutlined, ArrowRightOutlined, DeleteOutlined, DownOutlined, EditOutlined, PlusOutlined, RightOutlined
} from "@ant-design/icons";
import {Button, Flex, Input, Menu, Modal, Space, Tooltip, type InputRef, type MenuProps} from "antd";
import {
	Background, Controls, Position, ReactFlow,
	type Edge, type Node, type NodeProps, type NodeTypes, type OnNodesChange, type ReactFlowInstance, type XYPosition
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
	addMindMapTopic, layoutMindMap, MIND_MAP_LABEL_LIMIT, MIND_MAP_MAX_NODES, MIND_MAP_ROOT,
	removeMindMapBranch, type AddMindMapTopicOptions, type MindMapTopic
} from "../../../shared/mindMap.ts";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";

const branchColors = ["#5ad4ce", "#86a5ff", "#cf9aff", "#f1ae68", "#7cdb99", "#ef93ad"];
const origin: [number, number] = [0.5, 0.5];
const fitOptions = {padding: 0.22, maxZoom: 1.1};

type TopicData = {
	label: string;
	color: string;
	direction: "left" | "right";
	root: boolean;
	hasChildren: boolean;
	collapsed: boolean;
	editing: boolean;
	atLimit: boolean;
	onEdit: (id: string) => void;
	onSave: (id: string, label: string) => void;
	onCancel: () => void;
	onToggle: (id: string) => void;
	onAddChild: (id: string, anchor: HTMLElement) => void;
	onAddSibling: (id: string) => void;
};
type TopicNode = Node<TopicData, "topic">;
type DragState = {id: string; position: XYPosition};
type TopicMenuPlacement = {id: string; x: number; y: number; sidesOnly?: boolean};
type UpdateTopics = (update: (topics: MindMapTopic[]) => MindMapTopic[]) => void;

function TopicEditor({id, data}: {id: string; data: TopicData}) {
	const finished = useRef(false);
	const inputRef = useRef<InputRef>(null);
	useEffect(() => {
		const frame = requestAnimationFrame(() => inputRef.current?.focus({cursor: "all", preventScroll: true}));
		return () => cancelAnimationFrame(frame);
	}, []);
	const save = (label: string) => {
		if (finished.current) return;
		finished.current = true;
		data.onSave(id, label);
	};

	return (
		<Input
			className="nodrag nopan"
			size="small"
			ref={inputRef}
			aria-label="节点名称"
			defaultValue={data.label}
			maxLength={MIND_MAP_LABEL_LIMIT}
			onPressEnter={(event) => {
				if (!event.nativeEvent.isComposing) save(event.currentTarget.value);
			}}
			onBlur={(event) => save(event.currentTarget.value)}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				finished.current = true;
				data.onCancel();
			}}
		/>
	);
}

const MindMapTopicNode = memo(function MindMapTopicNode({id, data, selected}: NodeProps<TopicNode>) {
	const nodeClass = `mind-map-topic${data.root ? " is-root" : ""}${selected ? " is-selected" : ""}`;
	return (
		<div className={nodeClass} style={{"--mind-map-color": data.color} as CSSProperties}
			onDoubleClick={() => data.onEdit(id)}>
			{data.editing ? <TopicEditor id={id} data={data} /> : (
				<span className="mind-map-label" title={data.label}>{data.label}</span>
			)}
			{data.hasChildren && !data.root && (
				<button
					className={`mind-map-fold nodrag nopan is-${data.direction}`}
					type="button"
					aria-expanded={!data.collapsed}
					aria-label={`${data.collapsed ? "展开" : "折叠"} ${data.label}`}
					onClick={(event) => {
						event.stopPropagation();
						data.onToggle(id);
					}}
				>
					{data.collapsed ? <RightOutlined /> : <DownOutlined />}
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
			{!data.editing && !data.hasChildren && (
				<button
					type="button" className="mind-map-quick-add is-child nodrag nopan"
					aria-label={`添加子节点 ${data.label}`} title="添加子节点" disabled={data.atLimit}
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						data.onAddChild(id, event.currentTarget);
					}}
				>
					<PlusOutlined />
				</button>
			)}
		</div>
	);
});
const nodeTypes = {topic: MindMapTopicNode} satisfies NodeTypes;

function topicGeometry(root: boolean, direction: "left" | "right") {
	const width = root ? 188 : 174;
	const height = root ? 58 : 48;
	const y = height / 2;
	const left = {position: Position.Left, x: 0, y, width: 0, height: 0};
	const right = {position: Position.Right, x: width, y, width: 0, height: 0};
	const handles: NonNullable<TopicNode["handles"]> = root
		? [{...left, id: "left", type: "source"}, {...right, id: "right", type: "source"}]
		: [
			{...(direction === "left" ? right : left), id: "in", type: "target"},
			{...(direction === "left" ? left : right), id: direction, type: "source"}
		];
	return {width, height, measured: {width, height}, handles};
}

function TopicContextMenu({placement, items, onSelect, onClose}: {
	placement: TopicMenuPlacement;
	items: MenuProps["items"];
	onSelect: (action: string) => void;
	onClose: () => void;
}) {
	const menuRef = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		const element = menuRef.current;
		if (!element) return;
		const position = () => {
			const {width, height} = element.getBoundingClientRect();
			element.style.left = `${Math.max(0, Math.min(placement.x, window.innerWidth - width))}px`;
			element.style.top = `${Math.max(0, Math.min(placement.y, window.innerHeight - height))}px`;
		};
		position();
		element.querySelector<HTMLElement>("[role=menu]")?.focus({preventScroll: true});
		const closeOutside = (event: PointerEvent) => {
			if (event.target instanceof globalThis.Node && !element.contains(event.target)) onClose();
		};
		const closeOnEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			onClose();
		};
		window.addEventListener("resize", position);
		document.addEventListener("pointerdown", closeOutside, true);
		window.addEventListener("keydown", closeOnEscape, true);
		return () => {
			window.removeEventListener("resize", position);
			document.removeEventListener("pointerdown", closeOutside, true);
			window.removeEventListener("keydown", closeOnEscape, true);
		};
	}, [onClose, placement]);

	return createPortal(
		<div ref={menuRef} className="mind-map-context-menu" onContextMenu={(event) => event.preventDefault()}>
			<Menu aria-label="脑图节点菜单" selectable={false} items={items}
				onClick={({key}) => onSelect(key)} />
		</div>,
		document.body
	);
}

export default function MindMapCanvas({topics, updateTopics}: {topics: MindMapTopic[]; updateTopics: UpdateTopics}) {
	const active = useKeepAliveActive();
	const [selectedId, setSelectedId] = useState<string | null>(MIND_MAP_ROOT);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [drag, setDrag] = useState<DragState>();
	const [fitRevision, setFitRevision] = useState(0);
	const [revealId, setRevealId] = useState<string | null>(null);
	const [contextMenu, setContextMenu] = useState<TopicMenuPlacement | null>(null);
	const [deleteId, setDeleteId] = useState<string | null>(null);
	const flowRef = useRef<ReactFlowInstance<TopicNode> | null>(null);
	const canvasRef = useRef<HTMLDivElement>(null);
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

	const layout = useMemo(() => layoutMindMap(topics, drag), [topics, drag]);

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

	const edit = (id: string) => {
		setSelectedId(id);
		setEditingId(id);
	};

	const saveLabel = (id: string, text: string) => {
		const label = text.trim();
		if (label) updateTopics((current) => current.map((topic) =>
			topic.id === id && topic.label !== label ? {...topic, label} : topic));
		setEditingId((current) => current === id ? null : current);
	};

	const cancelEdit = () => setEditingId(null);

	const toggle = (id: string) => {
		updateTopics((current) => current.map((topic) => topic.id === id ? {...topic, collapsed: !topic.collapsed} : topic));
		setSelectedId(id);
	};

	const add = (parentId: string, options?: AddMindMapTopicOptions) => {
		if (atLimit) return;
		const id = `topic-${Array.from(crypto.getRandomValues(new Uint32Array(2))).join("-")}`;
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

	const addChild = (id: string, anchor?: HTMLElement) => {
		if (atLimit) return;
		if (id === MIND_MAP_ROOT) {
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
		setEditingId(null);
		setDeleteId(null);
	};

	const onNodesChange: OnNodesChange<TopicNode> = (changes) => {
		const selection = changes.getByType("select").find((change) => change.selected);
		if (selection) setSelectedId(selection.id);
		const moving = changes.getByType("position").find((change) => change.position);
		if (!moving?.position) return;
		if (moving.dragging) setDrag({id: moving.id, position: moving.position});
		else if (!drag) savePosition(moving.id, moving.position);
	};

	const savePosition = (id: string, position: XYPosition) => {
		updateTopics((current) => {
			const entry = layoutMindMap(current).find((topic) => topic.id === id);
			if (!entry) return current;
			const dx = position.x - entry.position.x;
			const dy = position.y - entry.position.y;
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
		const id = selectedId ?? MIND_MAP_ROOT;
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

	const nodes: TopicNode[] = layout.map((topic) => ({
		id: topic.id, type: "topic", position: topic.position, selected: topic.id === selectedId,
		...topicGeometry(topic.parentId === null, topic.direction),
		draggable: topic.id !== editingId, connectable: false, ariaLabel: topic.label,
		data: {
			label: topic.label, color: branchColors[topic.branch % branchColors.length] ?? "#6ed9d2",
			root: topic.parentId === null, direction: topic.direction, hasChildren: topic.hasChildren,
			collapsed: Boolean(topic.collapsed), editing: topic.id === editingId, atLimit,
			onEdit: edit, onSave: saveLabel, onCancel: cancelEdit, onToggle: toggle, onAddChild: addChild, onAddSibling: addSibling
		}
	}));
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
			...(menuTopic.parentId && menuTopic.hasChildren ? [
				{key: "fold", icon: menuTopic.collapsed ? <RightOutlined /> : <DownOutlined />,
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
			case "fold": toggle(id); break;
			case "delete": setDeleteId(id); break;
		}
	};

	return (
		<div className="mind-map-editor" onKeyDownCapture={handleKeyDown}>
			<Flex className="mind-map-toolbar" gap={8} align="center" justify="space-between" wrap>
				<Space wrap size={6}>
					<Tooltip title="Alt + Enter">
						<Button type="primary" icon={<PlusOutlined />} disabled={atLimit}
							onClick={(event) => addChild(selectedId ?? MIND_MAP_ROOT, event.currentTarget)}>添加子节点</Button>
					</Tooltip>
					<Button disabled={atLimit || !selected?.parentId}
						onClick={() => selected && addSibling(selected.id)}>添加同级节点</Button>
					<Tooltip title="F2 或双击节点">
						<Button icon={<EditOutlined />} disabled={!selected} onClick={() => selected && edit(selected.id)}>编辑节点</Button>
					</Tooltip>
					<Button icon={<DeleteOutlined />} disabled={!selected?.parentId}
						onClick={() => selected && setDeleteId(selected.id)}>删除分支</Button>
					<Button icon={<ApartmentOutlined />} onClick={arrange}>整理布局</Button>
				</Space>
			</Flex>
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
					onNodeDragStop={(_event, node) => savePosition(node.id, node.position)}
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
					<Controls showInteractive={false} fitViewOptions={fitOptions} aria-label="画布缩放控制" />
				</ReactFlow>
			</div>
			{active && contextMenu && menuTopic && <TopicContextMenu placement={contextMenu} items={menuItems}
				onSelect={selectMenuAction} onClose={closeMenu} />}
			<Modal open={active && Boolean(deleteTopic?.parentId)} title={`删除「${deleteTopic?.label ?? ""}」及其子节点？`}
				okText="删除" cancelText="取消" okButtonProps={{danger: true}}
				onOk={() => deleteTopic && remove(deleteTopic)} onCancel={() => setDeleteId(null)} />
		</div>
	);
}
