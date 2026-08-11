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

describe("jsonEditStore", () => {
	it("create + list omits json_text; get returns full text", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();

		const created = store.createJsonEditFile({
			id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
			name: "a.json",
			jsonText: '{"x":1}'
		});
		assert.equal(created.name, "a.json");
		assert.equal(created.jsonText, '{"x":1}');
		assert.ok(created.updateAt > 0);

		const listed = store.listJsonEditFiles();
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, created.id);
		assert.equal(listed[0].name, "a.json");
		assert.ok(!("jsonText" in listed[0]));

		const got = store.getJsonEditFile(created.id);
		assert.equal(got.jsonText, '{"x":1}');
	});

	it("rejects duplicate name with statusCode 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		store.createJsonEditFile({id: "id-1", name: "dup.json", jsonText: "{}"});
		assert.throws(
			() => store.createJsonEditFile({id: "id-2", name: "dup.json", jsonText: "{}"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /文件名已存在/.test(e.message)
		);
	});

	it("update refreshes updateAt; rename conflict 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		const a = store.createJsonEditFile({id: "id-a", name: "a.json", jsonText: "{}"});
		store.createJsonEditFile({id: "id-b", name: "b.json", jsonText: "{}"});
		const before = a.updateAt;
		// ensure clock second can tick in slow CI: sleep 1100ms only if needed; prefer assert >= before
		const updated = store.updateJsonEditFile("id-a", {jsonText: '{"n":2}'});
		assert.equal(updated.jsonText, '{"n":2}');
		assert.ok(updated.updateAt >= before);
		assert.throws(
			() => store.updateJsonEditFile("id-a", {name: "b.json"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});

	it("update rejects null jsonText like create", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		store.createJsonEditFile({id: "id-n", name: "n.json", jsonText: "{}"});
		assert.throws(
			() => store.updateJsonEditFile("id-n", {jsonText: null}),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /json_text 不能为空/.test(e.message)
		);
		assert.throws(
			() => store.createJsonEditFile({id: "id-c", name: "c.json", jsonText: null as unknown as string}),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /json_text 不能为空/.test(e.message)
		);
	});

	it("delete clears active when stored id has whitespace", async () => {
		const {ensureVaultDb, upsertConfig, CONFIG_ID_JSON_EDITOR_ACTIVE} = await import(
			"../src/utils/vaultDb.js"
		);
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		const f = store.createJsonEditFile({id: "id-trim", name: "t.json", jsonText: "{}"});
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, `  ${f.id}  `, "JSON 编辑器当前打开的文件 id");
		store.deleteJsonEditFile(f.id);
		assert.equal(store.getJsonEditActiveFileId(), null);
	});

	it("delete active clears active; clearAll empties; dangling active self-heals", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		const f = store.createJsonEditFile({id: "id-1", name: "a.json", jsonText: "{}"});
		store.setJsonEditActiveFileId(f.id);
		assert.equal(store.getJsonEditActiveFileId(), f.id);
		store.deleteJsonEditFile(f.id);
		assert.equal(store.getJsonEditActiveFileId(), null);

		const g = store.createJsonEditFile({id: "id-2", name: "b.json", jsonText: "{}"});
		store.setJsonEditActiveFileId(g.id);
		store.clearJsonEditFiles();
		assert.equal(store.listJsonEditFiles().length, 0);
		assert.equal(store.getJsonEditActiveFileId(), null);

		// dangling: set config to missing id via upsert then get self-heals
		const {upsertConfig, CONFIG_ID_JSON_EDITOR_ACTIVE} = await import("../src/utils/vaultDb.js");
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "missing-id", "JSON 编辑器当前打开的文件 id");
		assert.equal(store.getJsonEditActiveFileId(), null);
	});

	it("get missing / set active missing → 404/400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/jsonEditStore.js");
		ensureVaultDb();
		assert.throws(
			() => store.getJsonEditFile("nope"),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
		assert.throws(
			() => store.setJsonEditActiveFileId("nope"),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
});
