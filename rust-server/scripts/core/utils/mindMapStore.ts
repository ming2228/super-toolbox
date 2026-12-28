import {createHash, randomUUID} from "../../storage/native.js";
import {
	MIND_MAP_NAME_LIMIT, newMindMap, upgradeMindMapTopic, type MindMapTopic
} from "../../../../shared/mindMap.js";
import {
	DIAGRAM_LABEL, flowConnectionKey, flowNodePairKey, createDiagramIdGenerator, newFlowGraph,
	type DiagramCreate, type DiagramDocument, type DiagramKind, type DiagramPatch, type DiagramSummary, type FlowEdge, type FlowGraph
} from "../../../../shared/diagram.js";
import {getVaultDb} from "./vaultDb.js";

// QuickJS has no Web Crypto. The first and last UUID v4 groups contain only random bits.
export const newDiagramId = createDiagramIdGenerator(() => {
	const uuid = randomUUID();
	return BigInt("0x" + uuid.slice(0, 8) + uuid.slice(-8));
});

type SummaryRow = {id: string; name: string; kind: DiagramKind; revision: number; updated_at: number};
type DocumentRow = SummaryRow & {topics_json: string; flow_json: string | null};

function repeatedFlowPairs(edges: FlowEdge[]): Set<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const edge of edges) {
		const pair = flowNodePairKey(edge);
		if (seen.has(pair)) repeated.add(pair);
		seen.add(pair);
	}
	return repeated;
}

function flowPairConflict(): never {
	throw Object.assign(new Error("两个节点之间最多只能有一条直连，回连请经过另一个节点"), {statusCode: 400});
}

function summary({id, name, kind, revision, updated_at}: SummaryRow): DiagramSummary {
	return {id, name, kind, revision, updatedAt: updated_at};
}

function document(row: DocumentRow): DiagramDocument {
	if (row.kind === "flowchart") return {...summary(row), kind: row.kind, flow: JSON.parse(row.flow_json!) as FlowGraph};
	const topics = JSON.parse(row.topics_json) as (MindMapTopic & {comment?: unknown})[];
	return {...summary(row), kind: "mind-map", topics: topics.map(upgradeMindMapTopic)};
}

function writeConflict(id: string, expectedKind?: DiagramKind): never {
	const row = getVaultDb().prepare("SELECT kind FROM mind_map WHERE id = ?").get(id) as {kind: DiagramKind} | undefined;
	if (!row) throw Object.assign(new Error("文档不存在或已删除"), {statusCode: 404});
	if (expectedKind && row.kind !== expectedKind) throw Object.assign(new Error("保存内容与文档类型不匹配"), {statusCode: 400});
	const label = DIAGRAM_LABEL[row.kind];
	throw Object.assign(new Error(`${label}已在其他窗口更新，请重新打开，或将当前编辑另存为新${label}`), {statusCode: 409});
}

export function listMindMaps(): DiagramSummary[] {
	const rows = getVaultDb().prepare(
		"SELECT id, name, kind, revision, updated_at FROM mind_map ORDER BY updated_at DESC, id"
	).all() as SummaryRow[];
	return rows.map(summary);
}

export function getMindMap(id: string): DiagramDocument {
	const row = getVaultDb().prepare("SELECT * FROM mind_map WHERE id = ?").get(id) as DocumentRow | undefined;
	if (!row) throw Object.assign(new Error("文档不存在或已删除"), {statusCode: 404});
	return document(row);
}

export function createDiagram(input: DiagramCreate): DiagramDocument {
	const {kind} = input;
	const id = newDiagramId();
	const updatedAt = Date.now();
	const content = input.kind === "flowchart"
		? {kind: input.kind, flow: input.flow ?? newFlowGraph(newDiagramId())}
		: {kind: input.kind, topics: input.topics ?? newMindMap(newDiagramId())};
	if (content.flow && repeatedFlowPairs(content.flow.edges).size) flowPairConflict();
	const db = getVaultDb();
	return db.transaction(() => {
		let {name} = input;
		if (name === undefined) {
			const prefix = `${DIAGRAM_LABEL[kind]}-untitled-`;
			const row = db.prepare(`
				INSERT INTO diagram_sequence (kind, last_number)
				SELECT ?, 1 + COALESCE(MAX(CAST(substr(name, length(?) + 1) AS INTEGER)), 0)
				FROM mind_map WHERE name GLOB (? || '[0-9]*')
				  AND name = ? || CAST(CAST(substr(name, length(?) + 1) AS INTEGER) AS TEXT)
				  AND CAST(substr(name, length(?) + 1) AS INTEGER) < 9007199254740991
				ON CONFLICT(kind) DO UPDATE SET last_number = MAX(diagram_sequence.last_number + 1, excluded.last_number)
				RETURNING last_number
			`).get(kind, prefix, prefix, prefix, prefix, prefix) as {last_number: number};
			name = `${prefix}${row.last_number}`;
		}
		db.prepare(
			"INSERT INTO mind_map (id, name, kind, topics_json, flow_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)"
		).run(id, name, kind, JSON.stringify(content.topics ?? []), content.flow ? JSON.stringify(content.flow) : null, updatedAt);
		return {id, name, revision: 1, updatedAt, ...content};
	}).immediate();
}

export function migrateMindMap(topics: MindMapTopic[]): DiagramDocument {
	const json = JSON.stringify(topics);
	const id = `legacy-${createHash("sha256").update(json).digest()}`;
	const root = topics.find(({parentId}) => parentId === null)!;
	const name = root.label === "中心主题" ? "原有脑图" : root.label.slice(0, MIND_MAP_NAME_LIMIT);
	getVaultDb().prepare(
		"INSERT INTO mind_map (id, name, topics_json, revision, updated_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(id) DO NOTHING"
	).run(id, name, json, Date.now());
	return getMindMap(id);
}

export function updateMindMap(
	id: string, {revision, name, topics, flow}: DiagramPatch
): DiagramDocument {
	const kind = flow ? "flowchart" : topics ? "mind-map" : undefined;
	if (flow) {
		const repeated = repeatedFlowPairs(flow.edges);
		if (repeated.size) {
			const previous = getMindMap(id);
			if (previous.kind !== "flowchart" || previous.revision !== revision) return writeConflict(id, kind);
			const originalConnections = new Map(previous.flow.edges.map((edge) => [edge.id, flowConnectionKey(edge)]));
			// Keep historical links editable while preventing additional links between the same two nodes.
			if (flow.edges.some((edge) => repeated.has(flowNodePairKey(edge)) &&
				originalConnections.get(edge.id) !== flowConnectionKey(edge))) flowPairConflict();
		}
	}
	const row = getVaultDb().prepare(`
		UPDATE mind_map
		SET name = COALESCE(?, name), topics_json = COALESCE(?, topics_json), flow_json = COALESCE(?, flow_json),
		    revision = revision + 1, updated_at = ?
		WHERE id = ? AND revision = ? AND kind = COALESCE(?, kind)
		RETURNING *
	`).get(name ?? null, topics ? JSON.stringify(topics) : null, flow ? JSON.stringify(flow) : null,
		Date.now(), id, revision, kind ?? null) as DocumentRow | undefined;
	if (!row) return writeConflict(id, kind);
	return document(row);
}

export function deleteMindMap(id: string, revision: number): void {
	if (!getVaultDb().prepare("DELETE FROM mind_map WHERE id = ? AND revision = ?").run(id, revision).changes) {
		writeConflict(id);
	}
}
