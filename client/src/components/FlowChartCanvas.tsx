import {memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode} from "react";
import {CommentOutlined, DeleteOutlined, EditOutlined, EyeInvisibleOutlined, EyeOutlined, MinusOutlined, PlusOutlined} from "@ant-design/icons";
import {Button, Modal, Space} from "antd";
import {
	Background, BaseEdge, ConnectionLineType, ConnectionMode, Controls, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow,
	type Connection, type Edge, type EdgeProps, type Node, type NodeProps, type NodeTypes, type OnNodesChange,
	type ReactFlowInstance, type XYPosition
} from "@xyflow/react";
import {FLOW_HANDLES, FLOW_MAX_EDGES, flowConnectionKey, flowNodePairKey, newDiagramId, type FlowConnection, type FlowGraph, type FlowNode} from "../../../shared/diagram.ts";
import {MIND_MAP_MAX_NODES} from "../../../shared/mindMap.ts";
import {DiagramNodeText, editDiagramNodes, newDiagramComment, type TopicEdit, type TopicField, type TopicTextData} from "./DiagramNodeText.tsx";
import DiagramContextMenu from "./DiagramContextMenu.tsx";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {openDiagramPosition, separateDiagramNodes} from "../utils/diagramPlacement.ts";

type StepNode = Node<TopicTextData & {canStartConnection: boolean}, "step">;
type StepEdge = Edge<{onRemove: (id: string) => void}, "step-link">;
type Selection = {kind: "node" | "edge"; id: string};
type Placement = {x: number; y: number} & ({kind: "node"; id: string} | {kind: "pane"; position: XYPosition});
const width = 174;
const origin: [number, number] = [0.5, 0.5];
const positions = {top: Position.Top, right: Position.Right, bottom: Position.Bottom, left: Position.Left};
const fitOptions = {padding: 0.22, maxZoom: 1};

const Step = memo(function Step({id, data, selected}: NodeProps<StepNode>) {
	return (
		<div className={`mind-map-topic flow-chart-step${selected ? " is-selected" : ""}`} onDoubleClick={() => data.onEdit(id)}>
			{FLOW_HANDLES.map((side) => <Handle key={side} id={side} type="source" position={positions[side]}
				className="flow-chart-port" title="拖动连线" isConnectableStart={data.canStartConnection} />)}
			<DiagramNodeText id={id} data={data} />
			{!data.editing && (
				<button type="button" className={`mind-map-quick-add is-comment nodrag nopan${data.comments?.length ? " has-comment" : ""}`}
					aria-label={`新增评论 ${data.label}`} title="新增评论" onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {event.stopPropagation(); data.onEdit(id, "comment");}}>
					<CommentOutlined />
				</button>
			)}
		</div>
	);
});
const nodeTypes = {step: Step} satisfies NodeTypes;

function StepLink({id, data, style, markerEnd, ...points}: EdgeProps<StepEdge>) {
	const [path, x, y] = getSmoothStepPath(points);
	return <>
		<BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />
		<foreignObject x={x - 12} y={y - 12} width={24} height={24} className="flow-edge-control">
			<button type="button" className="flow-edge-remove nodrag nopan" aria-label="快速删除连线" title="删除连线"
				onClick={(event) => {event.stopPropagation(); data?.onRemove(id);}}><MinusOutlined /></button>
		</foreignObject>
	</>;
}
const edgeTypes = {"step-link": StepLink};

function hasEndpoints(connection: Connection | Edge): connection is FlowConnection {
	return connection.source !== connection.target && FLOW_HANDLES.some((side) => side === connection.sourceHandle) &&
		FLOW_HANDLES.some((side) => side === connection.targetHandle);
}

function canConnect(graph: FlowGraph, connection: FlowConnection, reconnectingId?: string): boolean {
	const pair = flowNodePairKey(connection);
	return graph.nodes.some(({id}) => id === connection.source) && graph.nodes.some(({id}) => id === connection.target) &&
		!graph.edges.some((edge) => edge.id !== reconnectingId && flowNodePairKey(edge) === pair);
}

export default function FlowChartCanvas({graph, updateGraph, showComments, onToggleComments, saveStatus}: {
	graph: FlowGraph;
	updateGraph: (update: (current: FlowGraph) => FlowGraph) => void;
	showComments: boolean;
	onToggleComments: () => void;
	saveStatus: ReactNode;
}) {
	const active = useKeepAliveActive();
	const [selection, setSelection] = useState<Selection | null>(null);
	const [editing, setEditing] = useState<TopicEdit | null>(null);
	const [drag, setDrag] = useState<{id: string; position: XYPosition}>();
	const [heights, setHeights] = useState(() => new Map<string, number>());
	const [deleting, setDeleting] = useState<string | null>(null);
	const [menu, setMenu] = useState<Placement | null>(null);
	const flowRef = useRef<ReactFlowInstance<StepNode, StepEdge> | null>(null);
	const canvasRef = useRef<HTMLDivElement>(null);
	const reconnectingId = useRef<string | undefined>(undefined);
	const selectedNode = selection?.kind === "node" ? graph.nodes.find(({id}) => id === selection.id) : undefined;
	const deleteNode = graph.nodes.find(({id}) => id === deleting);
	const atLimit = graph.nodes.length >= MIND_MAP_MAX_NODES;
	const canStartConnection = graph.edges.length < FLOW_MAX_EDGES;
	const connectedPairs = useMemo(() => {
		const pairs = new Map<string, string | null>();
		for (const edge of graph.edges) {
			const pair = flowNodePairKey(edge);
			pairs.set(pair, pairs.has(pair) ? null : edge.id);
		}
		return pairs;
	}, [graph.edges]);
	const closeMenu = useCallback(() => setMenu(null), []);
	const sizeOf = useCallback(({id}: FlowNode) => ({width, height: heights.get(id) ?? 48}), [heights]);

	useEffect(() => {
		if (!active) {
			setMenu(null);
			setDeleting(null);
		}
	}, [active]);

	useEffect(() => {
		if (!active || editing || drag || !graph.nodes.every(({id}) => heights.has(id))) return;
		updateGraph((current) => {
			const nodes = separateDiagramNodes(current.nodes, sizeOf);
			return nodes === current.nodes ? current : {...current, nodes};
		});
	}, [active, drag, editing, graph.nodes, heights, sizeOf, updateGraph]);

	const edit = (id: string, field: TopicField = "label", commentId?: string) => {
		setSelection({kind: "node", id});
		setEditing({id, field, commentId});
	};
	const closeEditor = (entry: TopicEdit) => setEditing((current) => current === entry ? null : current);
	const saveField = (entry: TopicEdit, text: string) => {
		const value = text.trim();
		const appended = newDiagramComment(entry, value);
		updateGraph((current) => {
			const nodes = editDiagramNodes(current.nodes, entry, value, appended);
			return nodes === current.nodes ? current : {...current, nodes};
		});
		closeEditor(entry);
	};

	const add = (at?: XYPosition) => {
		if (atLimit) return;
		const flow = flowRef.current;
		const bounds = canvasRef.current?.getBoundingClientRect();
		const center = flow && bounds ? flow.screenToFlowPosition({x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2}) : {x: 0, y: 0};
		const desired = at ?? (selectedNode ? {x: selectedNode.position.x + width + 72, y: selectedNode.position.y} : center);
		const position = openDiagramPosition(desired, {width, height: 48}, graph.nodes.map((node) => ({...sizeOf(node), position: node.position})));
		let id = newDiagramId();
		while (graph.nodes.some((node) => node.id === id)) id = newDiagramId();
		updateGraph((current) => current.nodes.length >= MIND_MAP_MAX_NODES ? current : {
			...current, nodes: [...current.nodes, {id, label: "新节点", position}]
		});
		if (flow && bounds) {
			const screen = flow.flowToScreenPosition(position);
			if (screen.x < bounds.left + 100 || screen.x > bounds.right - 100 ||
				screen.y < bounds.top + 48 || screen.y > bounds.bottom - 48) {
				void flow.setCenter(position.x, position.y, {zoom: flow.getZoom()});
			}
		}
		edit(id);
	};

	const onNodesChange: OnNodesChange<StepNode> = (changes) => {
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
		const selected = changes.getByType("select").find((change) => change.selected);
		if (selected) setSelection({kind: "node", id: selected.id});
		const moving = changes.getByType("position").find((change) => change.position);
		if (!moving?.position) return;
		const {id, position} = moving;
		if (moving.dragging) {
			setDrag({id, position});
			return;
		}
		setDrag(undefined);
		updateGraph((current) => {
			const node = current.nodes.find((item) => item.id === id);
			if (!node) return current;
			const occupied = current.nodes.filter((node) => node.id !== id).map((node) => ({...sizeOf(node), position: node.position}));
			const free = openDiagramPosition(position, sizeOf(node), occupied);
			if (node.position.x === free.x && node.position.y === free.y) return current;
			return {...current, nodes: current.nodes.map((item) => item === node ? {...node, position: free} : item)};
		});
	};

	const connect = (connection: Connection) => {
		if (!hasEndpoints(connection)) return;
		let id = newDiagramId();
		const ids = new Set(graph.edges.map(({id}) => id));
		while (ids.has(id)) id = newDiagramId();
		updateGraph((current) => {
			if (current.edges.length >= FLOW_MAX_EDGES || !canConnect(current, connection)) return current;
			return {...current, edges: [...current.edges, {...connection, id}]};
		});
	};

	const reconnect = (edge: StepEdge, connection: Connection) => {
		if (!hasEndpoints(connection) || !hasEndpoints(edge)) return;
		const previous = flowConnectionKey(edge);
		if (flowConnectionKey(connection) === previous) return;
		updateGraph((current) => {
			const existing = current.edges.find(({id}) => id === edge.id);
			if (!existing || flowConnectionKey(existing) !== previous || !canConnect(current, connection, edge.id)) return current;
			return {...current, edges: current.edges.map((item) => item === existing ? {...item, ...connection} : item)};
		});
	};

	const isValidConnection = (connection: Connection | Edge) => {
		if (!hasEndpoints(connection) || (!canStartConnection && reconnectingId.current === undefined)) return false;
		const existingId = connectedPairs.get(flowNodePairKey(connection));
		return existingId === undefined || existingId === reconnectingId.current;
	};

	const removeEdge = (id: string) => {
		updateGraph((current) => {
			const edges = current.edges.filter((edge) => edge.id !== id);
			return edges.length === current.edges.length ? current : {...current, edges};
		});
		setSelection((value) => value?.kind === "edge" && value.id === id ? null : value);
	};
	const removeSelection = () => {
		if (selectedNode) setDeleting(selectedNode.id);
		if (selection?.kind === "edge") removeEdge(selection.id);
	};
	const removeNode = () => {
		if (!deleteNode) return;
		const {id} = deleteNode;
		updateGraph((current) => ({
			nodes: current.nodes.filter((node) => node.id !== id),
			edges: current.edges.filter(({source, target}) => source !== id && target !== id)
		}));
		setHeights((previous) => {
			const next = new Map(previous);
			next.delete(id);
			return next;
		});
		setSelection(null);
		setEditing(null);
		setDeleting(null);
	};

	const nodes: StepNode[] = graph.nodes.map(({id, label, comments, position}) => {
		const height = heights.get(id);
		return {
			id, type: "step", width, measured: height === undefined ? undefined : {width, height},
			position: drag?.id === id ? drag.position : position, dragging: drag?.id === id,
			selected: selectedNode?.id === id, ariaLabel: label,
			data: {label, comments, showComments, canStartConnection, editing: editing?.id === id ? editing : undefined,
				onEdit: edit, onCancel: closeEditor, onSave: saveField}
		};
	});
	const edges: StepEdge[] = graph.edges.map((edge) => {
		const selected = selection?.kind === "edge" && selection.id === edge.id;
		const color = selected ? "#91caff" : "#6686ae";
		return {...edge, selected, reconnectable: selected, type: "step-link", data: {onRemove: removeEdge},
			markerEnd: {type: MarkerType.ArrowClosed, color}, style: {stroke: color, strokeWidth: selected ? 2.5 : 1.6}};
	});
	const selectMenuItem = (key: string) => {
		if (!menu) return;
		closeMenu();
		if (menu.kind === "pane") add(menu.position);
		else if (key === "delete") setDeleting(menu.id);
		else edit(menu.id, key === "comment" ? "comment" : "label");
	};

	return (
		<div className="mind-map-editor">
			<div className="mind-map-toolbar">
				<Space wrap size={6}>
					<Button type="primary" icon={<PlusOutlined />} disabled={atLimit} onClick={() => add()}>添加节点</Button>
					<Button icon={<EditOutlined />} disabled={!selectedNode} onClick={() => selectedNode && edit(selectedNode.id)}>编辑节点</Button>
					<Button danger icon={<DeleteOutlined />} disabled={!selection} onClick={removeSelection}>
						{selection?.kind === "edge" ? "删除连线" : "删除节点"}
					</Button>
					<Button icon={showComments ? <EyeInvisibleOutlined /> : <EyeOutlined />} onClick={onToggleComments}>
						{showComments ? "隐藏评论" : "显示评论"}
					</Button>
				</Space>
				{saveStatus}
			</div>
			<div ref={canvasRef} className="mind-map-canvas" aria-label="流程图画布">
				<ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} nodeOrigin={origin}
					onInit={(flow) => {flowRef.current = flow;}} fitView fitViewOptions={fitOptions}
					connectionMode={ConnectionMode.Loose} connectionLineType={ConnectionLineType.SmoothStep}
					isValidConnection={isValidConnection} onConnect={connect} onReconnect={reconnect} reconnectRadius={8}
					onReconnectStart={(_, edge) => {reconnectingId.current = edge.id;}}
					onReconnectEnd={() => {reconnectingId.current = undefined;}}
					deleteKeyCode={null} multiSelectionKeyCode={null}
					onNodesChange={onNodesChange} onNodeClick={(_, node) => setSelection({kind: "node", id: node.id})}
					onEdgesChange={(changes) => {
						const selected = changes.getByType("select").find((change) => change.selected);
						if (selected) setSelection({kind: "edge", id: selected.id});
					}}
					onEdgeClick={(_, edge) => setSelection({kind: "edge", id: edge.id})}
					onPaneClick={() => {closeMenu(); setSelection(null);}} onMoveStart={closeMenu}
					onPaneContextMenu={(event) => {
						event.preventDefault();
						const {clientX: x, clientY: y} = event;
						const position = flowRef.current?.screenToFlowPosition({x, y});
						if (position) setMenu({kind: "pane", x, y, position});
					}}
					onNodeContextMenu={(event, node) => {
						event.preventDefault();
						setSelection({kind: "node", id: node.id});
						setMenu({kind: "node", id: node.id, x: event.clientX, y: event.clientY});
					}}
					minZoom={0.12} maxZoom={2.5} proOptions={{hideAttribution: true}}>
					<Background gap={18} color="#253142" />
					<Controls showInteractive={false} fitViewOptions={fitOptions} aria-label="画布缩放控制" />
				</ReactFlow>
			</div>
			{active && menu && <DiagramContextMenu placement={menu} label="流程图菜单" onClose={closeMenu} onSelect={selectMenuItem}
				items={menu.kind === "pane" ? [
					{key: "add", label: "创建节点", icon: <PlusOutlined />, disabled: atLimit}
				] : [
					{key: "edit", label: "编辑标题", icon: <EditOutlined />},
					{key: "comment", label: "新增评论", icon: <CommentOutlined />},
					{key: "delete", label: "删除节点", icon: <DeleteOutlined />, danger: true}
				]} />}
			<Modal open={active && Boolean(deleteNode)} title={`删除「${deleteNode?.label ?? ""}」？`} onOk={removeNode}
				onCancel={() => setDeleting(null)} okText="删除" cancelText="取消" okButtonProps={{danger: true}}>
				该节点关联的连线也会删除。
			</Modal>
		</div>
	);
}
