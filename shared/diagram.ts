import type {MindMapComment, MindMapDocument, MindMapSummary, MindMapTopic} from "./mindMap.js";

export const DIAGRAM_LABEL = {"mind-map": "脑图", flowchart: "流程图"} as const;
export const FLOW_HANDLES = ["top", "right", "bottom", "left"] as const;
export const FLOW_MAX_EDGES = 2000;
export const DIAGRAM_FORMAT = "super-toolbox.diagram";
export const DIAGRAM_VERSION = 1;
export const DIAGRAM_FILE_LIMIT = 6 * 1024 * 1024;

export type DiagramKind = keyof typeof DIAGRAM_LABEL;
export type DiagramSummary = MindMapSummary & {kind: DiagramKind};
export type FlowHandle = typeof FLOW_HANDLES[number];
export type FlowNode = {id: string; label: string; comments?: MindMapComment[]; position: {x: number; y: number}};
export type FlowConnection = {source: string; target: string; sourceHandle: FlowHandle; targetHandle: FlowHandle};
export type FlowEdge = FlowConnection & {id: string};
export type FlowGraph = {nodes: FlowNode[]; edges: FlowEdge[]};
export type FlowDocument = MindMapSummary & {kind: "flowchart"; flow: FlowGraph};
export type DiagramDocument = MindMapDocument | FlowDocument;
export type DiagramCreate = {name?: string} & (
	{kind: "mind-map"; topics?: MindMapTopic[]} | {kind: "flowchart"; flow?: FlowGraph}
);
export type DiagramPatch = {revision: number; name?: string; topics?: MindMapTopic[]; flow?: FlowGraph};

export function newFlowGraph(id: string): FlowGraph {
	return {nodes: [{id, label: "开始", position: {x: 0, y: 0}}], edges: []};
}

export function flowConnectionKey({source, target, sourceHandle, targetHandle}: FlowConnection): string {
	return JSON.stringify([source, target, sourceHandle, targetHandle]);
}

export function flowNodePairKey({source, target}: Pick<FlowConnection, "source" | "target">): string {
	return JSON.stringify(source < target ? [source, target] : [target, source]);
}

export function diagramFile(document: DiagramDocument) {
	const {kind, name} = document;
	const nodes = (document.kind === "flowchart" ? document.flow.nodes : document.topics)
		.map(({label, comments = [], ...node}: MindMapTopic | FlowNode) => ({...node, title: label, comments}));
	return {
		format: DIAGRAM_FORMAT, version: DIAGRAM_VERSION, kind, name, nodes,
		...(document.kind === "flowchart" ? {edges: document.flow.edges} : {})
	};
}

// Keep each browser tab and server runtime in its own 64-bit worker ID space.
export function createDiagramIdGenerator(randomWorkerId: () => bigint) {
	let workerId: bigint | undefined;
	let lastMillis = 0;
	let sequence = 0;

	return (): string => {
		workerId ??= randomWorkerId();
		const now = Date.now();
		if (now > lastMillis) {
			lastMillis = now;
			sequence = 0;
		} else if (++sequence === 4096) {
			lastMillis++;
			sequence = 0;
		}
		return ((BigInt(lastMillis) << 76n) | (workerId << 12n) | BigInt(sequence)).toString();
	};
}

export const newDiagramId = createDiagramIdGenerator(() => crypto.getRandomValues(new BigUint64Array(1))[0]!);
