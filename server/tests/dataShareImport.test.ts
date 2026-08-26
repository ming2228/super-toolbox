import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type {ShareInner} from "../src/utils/dataShareTypes.ts";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-share-import-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function emptyInner(overrides: Partial<ShareInner> = {}): ShareInner {
	return {
		exportedAt: "2026-01-01T00:00:00.000Z",
		categories: ["json"],
		jsonEdit: [],
		sqlProjects: [],
		redis: [],
		cos: [],
		mysql: [],
		...overrides,
	};
}

describe("previewShareInner + commitShareInner", () => {
	it("preview marks same json name as conflict; skip leaves local content", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {previewShareInner, commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		const preview = previewShareInner(inner);
		assert.equal(preview.length, 1);
		assert.equal(preview[0].kind, "json");
		assert.equal(preview[0].sourceId, "src-json-1");
		assert.equal(preview[0].name, "a.json");
		assert.equal(preview[0].conflict, true);

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "skip"}]);
		const got = jsonEdit.getJsonEditFile(local.id);
		assert.equal(got.jsonText, '{"old":true}');
		assert.equal(jsonEdit.listJsonEditFiles().length, 1);
	});

	it("overwrite replaces jsonText and keeps the local id", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "overwrite"}]);
		const got = jsonEdit.getJsonEditFile(local.id);
		assert.equal(got.id, local.id);
		assert.equal(got.jsonText, '{"imported":true}');
		assert.equal(jsonEdit.listJsonEditFiles().length, 1);
	});

	it("rename with suffix bak keeps a.json and adds a.json-bak", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "rename", suffix: "bak"}]);
		const listed = jsonEdit.listJsonEditFiles().map((f) => f.name).sort();
		assert.deepEqual(listed, ["a.json", "a.json-bak"]);
		const renamed = jsonEdit.listJsonEditFiles().find((f) => f.name === "a.json-bak")!;
		assert.equal(jsonEdit.getJsonEditFile(renamed.id).jsonText, '{"imported":true}');
		assert.notEqual(renamed.id, "local-json-id");
		assert.notEqual(renamed.id, "src-json-1");
	});

	it("two renames to the same name throw and roll back json count", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [
				{id: "src-json-1", name: "a.json", jsonText: '{"one":1}'},
				{id: "src-json-2", name: "a.json", jsonText: '{"two":2}'},
			],
		});
		const before = jsonEdit.listJsonEditFiles().length;

		assert.throws(
			() =>
				commitShareInner(inner, [
					{kind: "json", sourceId: "src-json-1", action: "rename", suffix: "bak"},
					{kind: "json", sourceId: "src-json-2", action: "rename", suffix: "bak"},
				])
		);
		assert.equal(jsonEdit.listJsonEditFiles().length, before);
		assert.equal(jsonEdit.getJsonEditFile("local-json-id").jsonText, '{"old":true}');
	});

	it("redis import re-encrypts with device key and decrypts via getRedisAccountForConnect", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const redis = await import("../src/utils/redisAccountStore.js");
		const {vaultEncrypt} = await import("../src/utils/vaultCrypto.js");
		const {getDeviceKeyMaterial} = await import("../src/utils/deviceKey.js");
		const {previewShareInner, commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const password = "secret-pass";
		const sourceCipher = vaultEncrypt(password, getDeviceKeyMaterial());
		const inner = emptyInner({
			categories: ["redis"],
			redis: [
				{
					id: "src-redis-1",
					name: "imported-redis",
					host: "127.0.0.1",
					port: 6379,
					db: 0,
					tls: false,
					username: "redis-user",
					password,
				},
			],
		});

		const preview = previewShareInner(inner);
		assert.equal(preview[0].conflict, false);
		assert.equal(preview[0].kind, "redis");

		commitShareInner(inner, [{kind: "redis", sourceId: "src-redis-1", action: "create"}]);
		const listed = redis.listRedisAccounts();
		assert.equal(listed.length, 1);
		const conn = redis.getRedisAccountForConnect(listed[0].id);
		assert.equal(conn.password, password);
		assert.equal(conn.username, "redis-user");
		const row = getVaultDb()
			.prepare(`SELECT password_enc FROM redis_account WHERE id = ?`)
			.get(listed[0].id) as {password_enc: string};
		assert.notEqual(row.password_enc, password);
		assert.notEqual(row.password_enc, sourceCipher);
	});
});
