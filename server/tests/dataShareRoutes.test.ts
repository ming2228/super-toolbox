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
