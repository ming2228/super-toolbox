import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "json-edit-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("buildShareInner", () => {
	it("exports selected json plaintext and leaves other categories empty", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {buildShareInner} = await import("../src/utils/dataShareExport.js");
		ensureVaultDb();

		jsonEdit.createJsonEditFile({
			id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
			name: "a.json",
			jsonText: '{"x":1}',
		});

		const inner = buildShareInner(["json"]);
		assert.equal(inner.jsonEdit.length, 1);
		assert.equal(inner.jsonEdit[0].jsonText, '{"x":1}');
		assert.equal(inner.jsonEdit[0].name, "a.json");
		assert.deepEqual(inner.sqlProjects, []);
		assert.deepEqual(inner.redis, []);
		assert.deepEqual(inner.cos, []);
		assert.deepEqual(inner.mysql, []);
		const dumped = JSON.stringify(inner);
		assert.ok(!dumped.includes("cipher_store"));
		assert.ok(!dumped.includes("user_key_enabled"));
	});

	it("exports redis password as plaintext, not password_enc", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const redis = await import("../src/utils/redisAccountStore.js");
		const {buildShareInner} = await import("../src/utils/dataShareExport.js");
		ensureVaultDb();

		const created = redis.createRedisAccount({
			name: "local",
			host: "127.0.0.1",
			port: 6379,
			password: "secret-pass",
		});
		const row = getVaultDb()
			.prepare(`SELECT password_enc FROM redis_account WHERE id = ?`)
			.get(created.id) as {password_enc: string};

		const inner = buildShareInner(["redis"]);
		assert.equal(inner.redis[0].password, "secret-pass");
		assert.notEqual(inner.redis[0].password, row.password_enc);
		assert.ok(row.password_enc.length > 0);
	});

	it("rejects an empty category list", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {buildShareInner} = await import("../src/utils/dataShareExport.js");
		ensureVaultDb();
		assert.throws(
			() => buildShareInner([]),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /类别/.test(e.message)
		);
	});

	it("rejects an illegal category id", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {buildShareInner} = await import("../src/utils/dataShareExport.js");
		ensureVaultDb();
		assert.throws(
			() => buildShareInner(["nope" as "json"]),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
});
