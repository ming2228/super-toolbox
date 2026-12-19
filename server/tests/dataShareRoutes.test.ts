import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-share-routes-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function buildApp() {
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
	const {dataShareRoutes} = await import("../src/routes/dataShare.js");
	const app = Fastify();
	await app.register(dataShareRoutes, {prefix: "/dataShare"});
	return app;
}

describe("dataShare routes", () => {
	it("POST /export rejects empty categories with 400", async () => {
		const app = await buildApp();
		const res = await app.inject({
			method: "POST",
			url: "/dataShare/export",
			payload: {categories: [], shareKey: "123456", confirmShareKey: "123456"},
		});
		assert.equal(JSON.parse(res.body).code, 400);
		await app.close();
	});

	it("POST /export json succeeds then preview with wrong shareKey fails", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		jsonEdit.createJsonEditFile({
			id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
			name: "a.json",
			jsonText: '{"x":1}',
		});

		const app = await buildApp();
		const exported = await app.inject({
			method: "POST",
			url: "/dataShare/export",
			payload: {categories: ["json"], shareKey: "123456", confirmShareKey: "123456"},
		});
		const exportBody = JSON.parse(exported.body);
		assert.equal(exportBody.code, 200);
		assert.equal(exportBody.result.format, "node-tools-share");

		const preview = await app.inject({
			method: "POST",
			url: "/dataShare/preview",
			payload: {envelope: exportBody.result, shareKey: "wrong1"},
		});
		assert.equal(JSON.parse(preview.body).code, 400);

		await app.close();
	});

	it("POST /commit applies skip and returns ok null", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		jsonEdit.createJsonEditFile({
			id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
			name: "a.json",
			jsonText: '{"x":1}',
		});

		const app = await buildApp();
		const exported = await app.inject({
			method: "POST",
			url: "/dataShare/export",
			payload: {categories: ["json"], shareKey: "123456", confirmShareKey: "123456"},
		});
		const envelope = JSON.parse(exported.body).result;

		const preview = await app.inject({
			method: "POST",
			url: "/dataShare/preview",
			payload: {envelope, shareKey: "123456"},
		});
		const previewBody = JSON.parse(preview.body);
		assert.equal(previewBody.code, 200);
		assert.equal(previewBody.result.items.length, 1);

		const committed = await app.inject({
			method: "POST",
			url: "/dataShare/commit",
			payload: {
				envelope,
				shareKey: "123456",
				decisions: [{kind: "json", sourceId: previewBody.result.items[0].sourceId, action: "skip"}],
			},
		});
		const commitBody = JSON.parse(committed.body);
		assert.equal(commitBody.code, 200);
		assert.equal(commitBody.result, null);

		await app.close();
	});
});

it("HTTP backups require explicit replacement, protect unrelated records and never preview secrets", async () => {
	const app = await buildApp();
	const {createCollection, putCollectionVar, listCollections, listCollectionVars} = await import("../src/utils/httpClientStore.js");
	const {getVaultDb} = await import("../src/utils/vaultDb.js");
	const {createJsonEditFile, listJsonEditFiles} = await import("../src/utils/jsonEditStore.js");
	const shareKey = "backup-test";
	const post = async (op: string, payload: object) => (await app.inject({
		method: "POST", url: "/dataShare/" + op, payload: {...payload, shareKey}
	})).json();
	try {
		const settings = {categories: ["http"], confirmShareKey: shareKey};
		assert.equal((await post("export", settings)).code, 400);
		const {id} = createCollection("saved");
		putCollectionVar({collectionId: id, key:"test", value:"fixture-secret"});
		const {result: envelope} = await post("export", settings);
		assert.equal(envelope.innerVersion, 2);
		assert.ok(!JSON.stringify(envelope).includes("fixture-secret"));
		const {result: {items}} = await post("preview", {envelope});
		assert.equal(items[0].conflict, true);
		assert.match(items[0].summary, /1 个集合/);
		assert.ok(!JSON.stringify(items).includes("fixture-secret"));
		createCollection("other");
		createJsonEditFile({id:"private",name:"notes",jsonText:"{}"});
		const commit = (action: string) => post("commit", {envelope, decisions:[{kind:"http",sourceId:"workspace",action}]});
		assert.equal((await commit("create")).code, 400);
		assert.equal((await commit("rename")).code, 400);
		assert.equal((await commit("skip")).success, true);
		assert.equal(listCollections().length, 2);
		getVaultDb().prepare("UPDATE http_collection SET mock_enabled=1").run();
		assert.equal((await commit("overwrite")).code, 400);
		assert.equal(listCollections().length, 2);
		getVaultDb().prepare("UPDATE http_collection SET mock_enabled=0").run();
		assert.equal((await commit("overwrite")).success, true);
		assert.equal(listCollections().length, 1);
		assert.equal(listCollectionVars(id)[0].value,"fixture-secret");
		assert.equal(listJsonEditFiles()[0].name,"notes");
	} finally {
		await app.close();
	}
});
