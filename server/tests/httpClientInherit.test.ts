import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;
let colId: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-inherit-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	const s = await import("../src/utils/httpClientStore.js");
	ensureVaultDb();
	colId = s.createCollection("shop").id;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function printMessages(ops: {type: string; message?: string}[]): string[] {
	return ops.filter((o) => o.type === "print").map((o) => o.message ?? "");
}

describe("inherited collection/folder ops", () => {
	it("stores collection and folder headers and skip lists", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		s.updateCollection(colId, {
			headers: [{key: "Authorization", value: "Bearer {{token}}", enabled: true}]
		});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {
			headers: [{key: "X-Folder", value: "1", enabled: true}],
			skipInheritPre: [colId]
		});
		const col = s.listCollections().find((c) => c.id === colId)!;
		assert.equal(col.headers[0].key, "Authorization");
		const f = s.listFolders(colId)[0];
		assert.equal(f.headers[0].value, "1");
		assert.deepEqual(f.skipInheritPre, [colId]);
		assert.deepEqual(f.skipInheritPost, []);
		assert.deepEqual(f.skipInheritHeaders, []);
	});

	it("resolves pre outer-to-inner and post inner-to-outer", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {
			preOps: [{type: "print", message: "COL-PRE"}],
			postOps: [{type: "print", message: "COL-POST"}]
		});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {
			preOps: [{type: "print", message: "F-PRE"}],
			postOps: [{type: "print", message: "F-POST"}]
		});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {
			preOps: [{type: "print", message: "R-PRE"}],
			postOps: [{type: "print", message: "R-POST"}]
		});
		const resolved = resolveRequestInherit(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["COL-PRE", "F-PRE", "R-PRE"]);
		assert.deepEqual(printMessages(resolved.postOps), ["R-POST", "F-POST", "COL-POST"]);
	});

	it("request skipInheritPre of all ancestors drops collection and folder pre", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {preOps: [{type: "print", message: "COL-PRE"}]});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {preOps: [{type: "print", message: "F-PRE"}]});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {
			preOps: [{type: "print", message: "R-PRE"}],
			skipInheritPre: [colId, folder.id]
		});
		const resolved = resolveRequestInherit(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["R-PRE"]);
	});

	it("folder skipInheritPre of collection drops collection for descendant request", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {preOps: [{type: "print", message: "COL-PRE"}]});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {
			preOps: [{type: "print", message: "F-PRE"}],
			skipInheritPre: [colId]
		});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {
			preOps: [{type: "print", message: "R-PRE"}],
			skipInheritPre: []
		});
		const resolved = resolveRequestInherit(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["F-PRE", "R-PRE"]);
	});

	it("request cannot re-enable collection pre skipped by folder", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {preOps: [{type: "print", message: "COL-PRE"}]});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {skipInheritPre: [colId]});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {skipInheritPre: []});
		const resolved = resolveRequestInherit(req.id);
		assert.equal(printMessages(resolved.preOps).includes("COL-PRE"), false);
	});

	it("merges headers outer-to-inner with child override", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {
			headers: [
				{key: "Authorization", value: "Bearer {{token}}", enabled: true},
				{key: "X-App", value: "shop", enabled: true}
			]
		});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/",
			headers: [{key: "authorization", value: "Bearer child", enabled: true}]
		});
		const resolved = resolveRequestInherit(req.id);
		const auth = resolved.headers.find((h) => h.key.toLowerCase() === "authorization");
		const app = resolved.headers.find((h) => h.key.toLowerCase() === "x-app");
		assert.equal(auth?.value, "Bearer child");
		assert.equal(app?.value, "shop");
	});

	it("case headers overlay request inherit result", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveRequestInherit} = await import("../src/utils/httpClientInherit.js");
		s.updateCollection(colId, {headers: [{key: "X-App", value: "shop", enabled: true}]});
		const req = s.createRequest({
			collectionId: colId,
			folderId: null,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		const cse = s.createRequestCase({
			requestId: req.id,
			name: "c1",
			headers: [{key: "X-App", value: "case", enabled: true}]
		});
		const resolved = resolveRequestInherit(req.id, cse.id);
		assert.equal(resolved.headers.find((h) => h.key.toLowerCase() === "x-app")?.value, "case");
	});
});

it("migrates inherit_pre 0 into skip list of ancestor ids", async () => {
	const s = await import("../src/utils/httpClientStore.js");
	const {getVaultDb, migrateHttpInheritSkipLists} = await import("../src/utils/vaultDb.js");
	const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
	const req = s.createRequest({
		collectionId: colId,
		folderId: folder.id,
		name: "get",
		method: "GET",
		url: "http://127.0.0.1/"
	});
	const db = getVaultDb();
	db.prepare(`UPDATE http_folder SET inherit_pre = 0, skip_inherit_pre_json = '[]' WHERE id = ?`).run(folder.id);
	db.prepare(`UPDATE http_request SET inherit_pre = 1, skip_inherit_pre_json = '[]' WHERE id = ?`).run(req.id);
	migrateHttpInheritSkipLists(db);
	const folderSkip = JSON.parse(
		(db.prepare(`SELECT skip_inherit_pre_json AS j FROM http_folder WHERE id = ?`).get(folder.id) as {j: string}).j
	);
	assert.deepEqual(folderSkip, [colId]);
	const reqSkip = JSON.parse(
		(db.prepare(`SELECT skip_inherit_pre_json AS j FROM http_request WHERE id = ?`).get(req.id) as {j: string}).j
	);
	assert.deepEqual(reqSkip, []);
	const folderFlag = (db.prepare(`SELECT inherit_pre AS f FROM http_folder WHERE id = ?`).get(folder.id) as {f: number}).f;
	assert.equal(folderFlag, 1);
});
