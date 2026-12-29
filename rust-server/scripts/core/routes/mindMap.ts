import type {Router} from "../router.js";
import {z} from "zod";
import {
	MIND_MAP_COMMENT_LIMIT, MIND_MAP_LABEL_LIMIT, MIND_MAP_MAX_NODES, MIND_MAP_NAME_LIMIT,
	parseMindMap, upgradeMindMapTopic
} from "../../../../shared/mindMap.js";
import {
	DIAGRAM_FILE_LIMIT, DIAGRAM_FORMAT, DIAGRAM_VERSION, FLOW_HANDLES, FLOW_MAX_EDGES, flowConnectionKey
} from "../../../../shared/diagram.js";
import {Result} from "../entity/Result.js";
import * as store from "../utils/mindMapStore.js";

// Cap the entire document payload, including all comments and JSON escaping.
const bodyLimit = DIAGRAM_FILE_LIMIT;
const name = z.string().trim().min(1, "请输入文档名称").max(MIND_MAP_NAME_LIMIT, "文档名称过长");
const topicId = z.string().min(1).max(128);
const revision = z.number().int().positive();
const comment = z.object({
	id: topicId,
	text: z.string().trim().min(1).max(MIND_MAP_COMMENT_LIMIT)
});
const comments = z.array(comment).refine((items) => new Set(items.map(({id}) => id)).size === items.length, "评论 ID 重复");
const textNode = z.object({
	id: topicId,
	label: z.string().trim().min(1).max(MIND_MAP_LABEL_LIMIT),
	comments: comments.optional()
});
const point = z.object({x: z.number().finite(), y: z.number().finite()});
const topics = z.array(textNode.extend({
	parentId: topicId.nullable(),
	side: z.enum(["left", "right"]).optional(),
	collapsed: z.boolean().optional(),
	offset: point.optional(),
	comment: z.string().trim().max(MIND_MAP_COMMENT_LIMIT).optional()
}).transform(upgradeMindMapTopic)).min(1).max(MIND_MAP_MAX_NODES).refine((items) =>
	new Set(items.map(({id}) => id)).size === items.length && items.filter(({parentId}) => parentId === null).length === 1 &&
	parseMindMap(JSON.stringify(items)).length === items.length, "脑图节点结构无效");

const connection = z.object({
	source: topicId, target: topicId, sourceHandle: z.enum(FLOW_HANDLES), targetHandle: z.enum(FLOW_HANDLES)
});
const flow = z.object({
	nodes: z.array(textNode.extend({position: point})).max(MIND_MAP_MAX_NODES),
	edges: z.array(connection.extend({id: topicId})).max(FLOW_MAX_EDGES)
}).refine(({nodes, edges}) => {
	const ids = new Set(nodes.map(({id}) => id));
	return ids.size === nodes.length && new Set(edges.map(({id}) => id)).size === edges.length &&
		new Set(edges.map(flowConnectionKey)).size === edges.length &&
		edges.every(({source, target}) => source !== target && ids.has(source) && ids.has(target));
}, "流程图节点或连线无效");

const create = z.union([
	z.object({name: name.optional(), kind: z.literal("mind-map").default("mind-map"), topics: topics.optional(), flow: z.never().optional()}),
	z.object({name: name.optional(), kind: z.literal("flowchart"), flow: flow.optional(), topics: z.never().optional()})
]);
const portableHeader = {format: z.preprocess(value => value === "node-tools.diagram" ? DIAGRAM_FORMAT : value, z.literal(DIAGRAM_FORMAT)), version: z.literal(DIAGRAM_VERSION), name};
const portableId = z.preprocess((id) => typeof id !== "string" || !id.trim() ? undefined : id, topicId.optional());
const portableNode = z.object({
	id: portableId, title: textNode.shape.label,
	comments: z.array(comment.extend({id: portableId})).optional()
});
const portableFile = z.discriminatedUnion("kind", [
	z.object({
		...portableHeader, kind: z.literal("mind-map"),
		nodes: z.array(portableNode.extend({
			parentId: topicId.nullable(), side: z.enum(["left", "right"]).optional(),
			offset: point.optional(), collapsed: z.boolean().optional()
		})).min(1).max(MIND_MAP_MAX_NODES)
	}),
	z.object({
		...portableHeader, kind: z.literal("flowchart"),
		nodes: z.array(portableNode.extend({position: point})).max(MIND_MAP_MAX_NODES),
		edges: z.array(connection.extend({
			id: portableId, sourceHandle: connection.shape.sourceHandle.default("right"),
			targetHandle: connection.shape.targetHandle.default("left")
		})).max(FLOW_MAX_EDGES)
	})
]);
const legacy = z.object({topics});
const update = z.object({revision, name: name.optional(), topics: topics.optional(), flow: flow.optional()}).strict()
	.refine((patch) => patch.name !== undefined || patch.topics !== undefined || patch.flow !== undefined, "请提交需要保存的内容")
	.refine((patch) => !(patch.topics && patch.flow), "每份文档只能保存一种图");

function fillMissingIds<T extends {id?: string}>(items: T[]): (T & {id: string})[] {
	const reserved = new Set(items.map(({id}) => id));
	return items.map((item) => {
		if (item.id !== undefined) return {...item, id: item.id};
		let id = store.newDiagramId();
		while (reserved.has(id)) id = store.newDiagramId();
		reserved.add(id);
		return {...item, id};
	});
}

function importNodes<T extends z.infer<typeof portableNode>>(nodes: T[]) {
	return fillMissingIds(nodes).map(({title, comments, ...node}) => ({
		...node, label: title, comments: comments && fillMissingIds(comments)
	}));
}

export async function mindMapRoutes(app: Router) {
	app.addHook("onRequest", async (_request, reply) => {
		reply.header("Cache-Control", "no-store");
	});
	app.setErrorHandler((error, _request, reply) => {
		const e = error as Error & {statusCode?: number};
		return reply.send(Result.error(e.statusCode ?? 500, e.statusCode ? e.message : "图文档操作失败"));
	});

	app.get("/documents", async () => Result.ok(store.listMindMaps()));
	app.get<{Params: {id: string}}>("/documents/:id", async (request) => Result.ok(store.getMindMap(request.params.id)));

	app.post("/documents", {bodyLimit}, async (request) => {
		const input = create.safeParse(request.body);
		if (!input.success) return Result.error(400, input.error.issues[0]?.message);
		return Result.ok(store.createDiagram(input.data));
	});

	app.post("/import", {bodyLimit}, async (request) => {
		const parsed = portableFile.safeParse(request.body);
		if (!parsed.success) return Result.error(400, "JSON 格式、版本或字段无效");
		const file = parsed.data;
		if (file.kind === "flowchart") {
			const content = flow.safeParse({nodes: importNodes(file.nodes), edges: fillMissingIds(file.edges)});
			if (!content.success) return Result.error(400, content.error.issues[0]?.message);
			return Result.ok(store.createDiagram({name: file.name, kind: file.kind, flow: content.data}));
		}
		const content = topics.safeParse(importNodes(file.nodes));
		if (!content.success) return Result.error(400, content.error.issues[0]?.message);
		return Result.ok(store.createDiagram({name: file.name, kind: file.kind, topics: content.data}));
	});

	app.post("/migration", {bodyLimit}, async (request) => {
		const input = legacy.safeParse(request.body);
		if (!input.success) return Result.error(400, "原有脑图的节点数据无效");
		return Result.ok(store.migrateMindMap(input.data.topics));
	});

	app.put<{Params: {id: string}}>("/documents/:id", {bodyLimit}, async (request) => {
		const input = update.safeParse(request.body);
		if (!input.success) return Result.error(400, input.error.issues[0]?.message);
		return Result.ok(store.updateMindMap(request.params.id, input.data));
	});

	app.delete<{Params: {id: string}; Querystring: {revision?: string}}>("/documents/:id", async (request) => {
		const expected = revision.safeParse(Number(request.query.revision));
		if (!expected.success) return Result.error(400, "缺少有效的脑图版本");
		store.deleteMindMap(request.params.id, expected.data);
		return Result.ok(null);
	});
}
