import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "img-convert-routes-"));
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
	const {tencentCosRoutes} = await import("../src/routes/tencentCos.js");
	const app = Fastify();
	await app.register(tencentCosRoutes, {prefix: "/tencentCos"});
	return app;
}

describe("tencentCos imageConvertConfig routes", () => {
	it("GET returns defaults then PUT round-trips", async () => {
		const app = await buildApp();
		const get1 = await app.inject({method: "GET", url: "/tencentCos/imageConvertConfig"});
		assert.equal(get1.statusCode, 200);
		const body1 = JSON.parse(get1.body);
		assert.equal(body1.code, 200);
		assert.equal(body1.result.format, "none");
		assert.equal(body1.result.jpegQuality, 100);
		assert.equal(body1.result.webpLossless, true);
		assert.equal(body1.result.webpQuality, 100);
		assert.equal(body1.result.matteColor, "#ffffff");

		const put = await app.inject({
			method: "PUT",
			url: "/tencentCos/imageConvertConfig",
			payload: {format: "webp", webpLossless: false, webpQuality: 90, matteColor: "#010203"}
		});
		assert.equal(JSON.parse(put.body).code, 200);
		assert.equal(JSON.parse(put.body).result.format, "webp");
		assert.equal(JSON.parse(put.body).result.webpQuality, 90);

		const get2 = await app.inject({method: "GET", url: "/tencentCos/imageConvertConfig"});
		assert.deepEqual(JSON.parse(get2.body).result, JSON.parse(put.body).result);
		await app.close();
	});
});
