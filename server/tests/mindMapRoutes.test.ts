import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, test} from "node:test";
import Fastify, {type FastifyInstance} from "fastify";
import {DIAGRAM_FORMAT, diagramFile, newDiagramId, newFlowGraph, type FlowDocument, type FlowGraph} from "../../shared/diagram.js";
import {addMindMapTopic, MIND_MAP_ROOT, newMindMap, type MindMapDocument, type MindMapTopic} from "../../shared/mindMap.js";
import {mindMapRoutes} from "../src/routes/mindMap.js";
import {closeVaultDb, getVaultDb} from "../src/utils/vaultDb.js";
import {setUserKey} from "../src/utils/vaultService.js";
import {clearVaultSession} from "../src/utils/vaultSession.js";

let app: FastifyInstance;
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "node-tools-mind-map-"));
	process.env.SQLITE_DIR = directory;
	app = Fastify();
	await app.register(mindMapRoutes, {prefix: "/mindMap"});
});

afterEach(async () => {
	await app.close();
	clearVaultSession();
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	await rm(directory, {recursive: true, force: true});
});

const base = "/mindMap/documents";
const mapUrl = (id: string) => `${base}/${id}`;

async function create(name: string): Promise<MindMapDocument> {
	const response = await app.inject({method: "POST", url: base, payload: {name}});
	assert.equal(response.json().code, 200);
	return response.json().result;
}

test("isolates named brain maps and saves them to SQLite without a Vault unlock", async () => {
	const password = "mind-map-fixture";
	setUserKey({key: password, confirmKey: password, idleTimeout: 30, idleUnit: "minutes"});
	clearVaultSession();
	const alpha = await create("方案一");
	const beta = await create("方案二");
	const topics = addMindMapTopic(alpha.topics, alpha.topics[0]!.id, "branch", {side: "left"});
	const updated = await app.inject({
		method: "PUT", url: mapUrl(alpha.id), payload: {revision: alpha.revision, name: "已重命名", topics}
	});
	assert.equal(updated.json().code, 200);
	const saved = updated.json().result as MindMapDocument;
	assert.equal(saved.revision, 2);
	assert.deepEqual(saved.topics, topics);
	closeVaultDb();
	assert.deepEqual((await app.inject({url: mapUrl(alpha.id)})).json().result, saved);
	assert.deepEqual((await app.inject({url: mapUrl(beta.id)})).json().result.topics, beta.topics);
	const list = (await app.inject({url: base})).json().result;
	assert.equal(list.length, 2);
	assert.ok(list.every((item: object) => !("topics" in item)));
});

test("rejects invalid topic trees and protects updates and deletions against stale revisions", async () => {
	const file = await create("流程");
	const invalid = await app.inject({method: "PUT", url: mapUrl(file.id), payload: {
		revision: file.revision, topics: [...file.topics, {id: "orphan", parentId: "missing", label: "失联"}]
	}});
	assert.equal(invalid.json().code, 400);
	const rename = await app.inject({method: "PUT", url: mapUrl(file.id), payload: {revision: 1, name: "已更新"}});
	assert.equal(rename.json().code, 200);
	const stale = await app.inject({method: "PUT", url: mapUrl(file.id), payload: {revision: 1, name: "旧内容"}});
	assert.equal(stale.json().code, 409);
	const rejectedDelete = await app.inject({method: "DELETE", url: `${mapUrl(file.id)}?revision=1`});
	assert.equal(rejectedDelete.json().code, 409);
	const remove = await app.inject({method: "DELETE", url: `${mapUrl(file.id)}?revision=2`});
	assert.equal(remove.json().code, 200);
	assert.equal((await app.inject({url: mapUrl(file.id)})).json().code, 404);
});

test("stores ordered multiline comments and can update or clear an individual comment", async () => {
	const file = await create("多行节点");
	const comments = [{id: "first", text: "备注一\n备注二"}, {id: "second", text: "第二条"}];
	const root = {...file.topics[0]!, label: "一\n二\n三", comments};
	const write = async (revision: number, topic: MindMapTopic) =>
		(await app.inject({method: "PUT", url: mapUrl(file.id), payload: {revision, topics: [topic]}})).json();
	assert.equal((await write(file.revision, root)).code, 200);
	closeVaultDb();
	const saved = (await app.inject({url: mapUrl(file.id)})).json().result as MindMapDocument;
	assert.deepEqual(saved.topics, [root]);
	assert.equal((await write(saved.revision, {...root, comments: [{id: "long", text: "上".repeat(2001)}]})).code, 400);
	assert.equal((await write(saved.revision, {...root, comments: [comments[0]!, comments[0]!]})).code, 400);
	const remaining = {id: "second", text: "修改后\n保留原编号"};
	const edited = await write(saved.revision, {...root, comments: [comments[0]!, remaining]});
	assert.deepEqual(edited.result.topics[0].comments, [comments[0], remaining]);
	const cleared = await write(edited.result.revision, {...root, comments: [remaining]});
	assert.equal(cleared.code, 200);
	assert.deepEqual(cleared.result.topics[0].comments, [remaining]);
	assert.equal(cleared.result.topics[0].label, root.label);
});

test("upgrades a SQLite table with legacy mind maps and preserves their comments", async () => {
	const file = await create("旧评论");
	const legacy = {...file.topics[0]!, comment: "旧版第一条\n第二行"};
	getVaultDb().prepare("UPDATE mind_map SET topics_json = ? WHERE id = ?").run(JSON.stringify([legacy]), file.id);
	getVaultDb().exec("ALTER TABLE mind_map DROP COLUMN kind; ALTER TABLE mind_map DROP COLUMN flow_json;");
	closeVaultDb();
	const loaded = (await app.inject({url: mapUrl(file.id)})).json().result as MindMapDocument;
	assert.equal(loaded.kind, "mind-map");
	const expected = {id: "legacy", text: legacy.comment};
	assert.deepEqual(loaded.topics[0]!.comments, [expected]);
	assert.equal("comment" in loaded.topics[0]!, false);
	const comments = [expected, {id: "next", text: "新增"}];
	const updated = await app.inject({method: "PUT", url: mapUrl(file.id), payload: {
		revision: loaded.revision, topics: [{...loaded.topics[0], comments}]
	}});
	assert.equal(updated.json().code, 200);
	assert.deepEqual(updated.json().result.topics[0].comments, comments);
});

test("repeating a browser migration preserves subsequent edits and creates one document", async () => {
	const topics = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "old", {side: "right"});
	const migrate = () => app.inject({method: "POST", url: "/mindMap/migration", payload: {topics}});
	const first = (await migrate()).json().result as MindMapDocument;
	assert.ok(first.id);
	const changed = await app.inject({method: "PUT", url: mapUrl(first.id), payload: {revision: first.revision, name: "迁移后的脑图"}});
	const second = await migrate();
	assert.deepEqual(second.json().result, changed.json().result);
	assert.equal((await app.inject({url: base})).json().result.length, 1);
});

test("persists flowchart positions, comments, branches and a retry cycle alongside mind maps", async () => {
	const tree = await create("脑图");
	const response = await app.inject({method: "POST", url: base, payload: {name: "流程图", kind: "flowchart"}});
	assert.equal(response.json().code, 200);
	const file = response.json().result as FlowDocument;
	assert.equal(file.kind, "flowchart");
	const start = file.flow.nodes[0]!.id;
	assert.deepEqual(file.flow, newFlowGraph(start));
	const flow: FlowGraph = {
		nodes: [
			...file.flow.nodes,
			{id: "verify", label: "验证\n结果", comments: [{id: "retry", text: "失败后\n重新开始"}], position: {x: 250, y: 40}},
			{id: "end", label: "完成", position: {x: 500, y: -40}}
		],
		edges: [
			{id: "one", source: start, target: "verify", sourceHandle: "right", targetHandle: "left"},
			{id: "two", source: "end", target: start, sourceHandle: "bottom", targetHandle: "bottom"},
			{id: "three", source: "verify", target: "end", sourceHandle: "right", targetHandle: "left"}
		]
	};
	const write = async (revision: number, graph: FlowGraph) =>
		(await app.inject({method: "PUT", url: mapUrl(file.id), payload: {revision, flow: graph}})).json();
	const saved = await write(file.revision, flow);
	assert.equal(saved.code, 200);
	assert.deepEqual(saved.result.flow, flow);
	assert.equal((await write(file.revision, flow)).code, 409);
	assert.equal((await write(saved.result.revision, {...flow, nodes: flow.nodes.slice(0, 2)})).code, 400);
	assert.equal((await write(saved.result.revision, {...flow, edges: [...flow.edges, {...flow.edges[0]!, id: "duplicate"}]})).code, 400);
	for (const conflicting of [
		{id: "parallel", source: start, target: "verify", sourceHandle: "top", targetHandle: "top"},
		{id: "reverse", source: "verify", target: start, sourceHandle: "bottom", targetHandle: "bottom"}
	] as const) {
		const denied = await write(saved.result.revision, {...flow, edges: [...flow.edges, conflicting]});
		assert.equal(denied.code, 400);
		assert.match(denied.message, /一条直连/);
	}
	for (const [id, patch] of [[file.id, {revision: 2, topics: tree.topics}], [tree.id, {revision: 1, flow}]] as const) {
		assert.equal((await app.inject({method: "PUT", url: mapUrl(id), payload: patch})).json().code, 400);
	}
	closeVaultDb();
	assert.deepEqual((await app.inject({url: mapUrl(file.id)})).json().result, saved.result);
	assert.deepEqual((await app.inject({url: mapUrl(tree.id)})).json().result, tree);
	const list = (await app.inject({url: base})).json().result;
	assert.deepEqual(list.map(({kind}: {kind: string}) => kind).sort(), ["flowchart", "mind-map"]);
	assert.ok(list.every((item: object) => !("flow" in item) && !("topics" in item)));
});

test("preserves existing double links during edits and permits removing them without adding new ones", async () => {
	const nodes = [
		{id: "a", label: "开始", position: {x: 0, y: 0}},
		{id: "b", label: "处理", position: {x: 220, y: 0}},
		{id: "c", label: "完成", position: {x: 440, y: 0}}
	];
	const forward = {id: "first", source: "a", target: "b", sourceHandle: "right", targetHandle: "left"} as const;
	const reverse = {id: "second", source: "b", target: "a", sourceHandle: "bottom", targetHandle: "bottom"} as const;
	const oldFlow = {nodes, edges: [forward, reverse]};
	const post = async (flow: FlowGraph) => (await app.inject({method: "POST", url: base,
		payload: {kind: "flowchart", name: "测试", flow}})).json();
	assert.equal((await post(oldFlow)).code, 400);
	const fresh = await post({nodes, edges: []});
	assert.equal(fresh.code, 200);
	const id = fresh.result.id;
	getVaultDb().prepare("UPDATE mind_map SET flow_json = ? WHERE id = ?").run(JSON.stringify(oldFlow), id);
	const write = async (revision: number, flow: FlowGraph) => (await app.inject({method: "PUT", url: mapUrl(id), payload: {revision, flow}})).json();
	const next = {nodes: nodes.map((node) => ({...node, label: `更新${node.label}`})), edges: [forward, reverse]};
	const saved = await write(1, next);
	assert.equal(saved.code, 200);
	assert.deepEqual(saved.result.flow, next);
	assert.equal((await write(1, next)).code, 409);
	assert.equal((await write(2, {...next, edges: [forward, {...reverse, sourceHandle: "top"}]})).code, 400);
	assert.equal((await write(2, {...next, edges: [reverse]})).code, 200);
	assert.equal((await write(3, next)).code, 400);
	assert.equal((await write(3, {...next, edges: [forward]})).code, 200);
});

test("allocates independent untitled sequences in SQLite and generates unique string IDs", async () => {
	const unnamed = async (kind: "mind-map" | "flowchart") => {
		const response = await app.inject({method: "POST", url: base, payload: {kind}});
		assert.equal(response.json().code, 200);
		return response.json().result;
	};
	const [first, second, flow] = await Promise.all([unnamed("mind-map"), unnamed("mind-map"), unnamed("flowchart")]);
	assert.deepEqual([first.name, second.name].sort(), ["脑图-untitled-1", "脑图-untitled-2"]);
	assert.equal(flow.name, "流程图-untitled-1");
	const ids = [first.id, second.id, flow.id, first.topics[0].id, second.topics[0].id, flow.flow.nodes[0].id];
	assert.ok(ids.every((id) => typeof id === "string" && /^\d{35,38}$/.test(id)));
	assert.equal(new Set(ids).size, ids.length);
	assert.equal(new Set(Array.from({length: 5000}, () => newDiagramId())).size, 5000);
	const remove = await app.inject({method: "DELETE", url: `${mapUrl(second.id)}?revision=1`});
	assert.equal(remove.json().code, 200);
	closeVaultDb();
	assert.equal((await unnamed("mind-map")).name, "脑图-untitled-3");
});

test("round trips portable JSON, retains imported IDs and rejects duplicate nodes or edge IDs", async () => {
	const portable = {format: DIAGRAM_FORMAT, version: 1, name: "导入测试"};
	const flow = {
		...portable, kind: "flowchart",
		nodes: [{id: "a", title: "提交", position: {x: 0, y: 0}, comments: [{id: " \t", text: "第一行\n第二行"}]},
			{id: "b", title: "检查", position: {x: 210, y: 80}}, {id: 12, title: "独立节点", position: {x: -220, y: 0}},
			{id: "retry", title: "重试", position: {x: 200, y: 175}}],
		edges: [{id: "a-b", source: "a", target: "b"}, {id: null, source: "b", target: "retry", sourceHandle: "bottom", targetHandle: "top"},
			{id: "retry-a", source: "retry", target: "a", sourceHandle: "left", targetHandle: "bottom"}]
	};
	const importFile = async (payload: object) => (await app.inject({method: "POST", url: "/mindMap/import", payload})).json();
	const imported = await importFile(flow);
	assert.equal(imported.code, 200);
	assert.deepEqual(imported.result.flow.nodes.slice(0, 2).map(({id}: {id: string}) => id), ["a", "b"]);
	assert.match(imported.result.flow.nodes[2].id, /^\d{35,38}$/);
	assert.match(imported.result.flow.nodes[0].comments[0].id, /^\d{35,38}$/);
	assert.equal(imported.result.flow.edges[0].id, "a-b");
	assert.match(imported.result.flow.edges[1].id, /^\d{35,38}$/);
	const clone = await importFile(diagramFile(imported.result));
	assert.equal(clone.code, 200);
	assert.notEqual(clone.result.id, imported.result.id);
	assert.deepEqual(diagramFile(clone.result), diagramFile(imported.result));
	assert.equal((await importFile({...flow, nodes: [flow.nodes[0], flow.nodes[0]]})).code, 400);
	assert.equal((await importFile({...flow, edges: [flow.edges[0], {...flow.edges[1], id: "a-b"}]})).code, 400);
	assert.equal((await importFile({...flow, edges: [...flow.edges, {source: "b", target: "a"}]})).code, 400);
	assert.equal((await importFile({...flow, edges: [{source: "a", target: "a"}]})).code, 400);
	assert.equal((await importFile({...flow, version: 2})).code, 400);

	const tree = {
		...portable, kind: "mind-map",
		nodes: [{id: "start", title: "中心", parentId: null},
			{id: "left", title: "左支", parentId: "start", side: "left", collapsed: true, offset: {x: -20, y: 10}},
			{title: "右支", parentId: "start", side: "right"}]
	};
	const treeCopy = await importFile(tree);
	assert.equal(treeCopy.code, 200);
	assert.equal(treeCopy.result.topics[0].id, "start");
	assert.equal(diagramFile(treeCopy.result).nodes[1]!.title, "左支");
	assert.equal((await importFile({...tree, nodes: [...tree.nodes, tree.nodes[1]]})).code, 400);
});
