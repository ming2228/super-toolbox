import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, test} from "node:test";
import Fastify, {type FastifyInstance} from "fastify";
import {addMindMapTopic, MIND_MAP_ROOT, newMindMap, type MindMapDocument} from "../../shared/mindMap.js";
import {mindMapRoutes} from "../src/routes/mindMap.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";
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
	const topics = addMindMapTopic(alpha.topics, MIND_MAP_ROOT, "branch", {side: "left"});
	const updated = await app.inject({
		method: "PUT", url: mapUrl(alpha.id), payload: {revision: alpha.revision, name: "已重命名", topics}
	});
	assert.equal(updated.json().code, 200);
	const saved = updated.json().result as MindMapDocument;
	assert.equal(saved.revision, 2);
	assert.deepEqual(saved.topics, topics);
	closeVaultDb();
	assert.deepEqual((await app.inject({url: mapUrl(alpha.id)})).json().result, saved);
	assert.deepEqual((await app.inject({url: mapUrl(beta.id)})).json().result.topics, newMindMap());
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
