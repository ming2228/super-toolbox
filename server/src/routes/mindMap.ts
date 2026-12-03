import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {
	MIND_MAP_LABEL_LIMIT, MIND_MAP_MAX_NODES, MIND_MAP_NAME_LIMIT, MIND_MAP_ROOT, parseMindMap
} from "../../../shared/mindMap.js";
import {Result} from "../entity/Result.js";
import * as store from "../utils/mindMapStore.js";

const bodyLimit = 512 * 1024;
const name = z.string().trim().min(1, "请输入脑图名称").max(MIND_MAP_NAME_LIMIT, "脑图名称过长");
const topicId = z.string().min(1).max(128);
const revision = z.number().int().positive();
const topics = z.array(z.object({
	id: topicId,
	parentId: topicId.nullable(),
	label: z.string().trim().min(1).max(MIND_MAP_LABEL_LIMIT),
	side: z.enum(["left", "right"]).optional(),
	collapsed: z.boolean().optional(),
	offset: z.object({x: z.number().finite(), y: z.number().finite()}).optional()
})).min(1).max(MIND_MAP_MAX_NODES).refine((items) =>
	items.some((item) => item.id === MIND_MAP_ROOT && item.parentId === null) &&
	parseMindMap(JSON.stringify(items)).length === items.length, "脑图节点结构无效");

const create = z.object({name, topics: topics.optional()});
const legacy = z.object({topics});
const update = z.object({revision, name: name.optional(), topics: topics.optional()})
	.refine((patch) => patch.name !== undefined || patch.topics !== undefined, "请提交需要保存的内容");

export async function mindMapRoutes(app: FastifyInstance) {
	app.addHook("onRequest", async (_request, reply) => {
		reply.header("Cache-Control", "no-store");
	});
	app.setErrorHandler((error, _request, reply) => {
		const e = error as Error & {statusCode?: number};
		return reply.send(Result.error(e.statusCode ?? 500, e.statusCode ? e.message : "脑图数据操作失败"));
	});

	app.get("/documents", async () => Result.ok(store.listMindMaps()));
	app.get<{Params: {id: string}}>("/documents/:id", async (request) => Result.ok(store.getMindMap(request.params.id)));

	app.post("/documents", {bodyLimit}, async (request) => {
		const input = create.safeParse(request.body);
		if (!input.success) return Result.error(400, input.error.issues[0]?.message);
		return Result.ok(store.createMindMap(input.data.name, input.data.topics));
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
