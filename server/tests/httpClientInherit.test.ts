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
	it("resolves pre outer-to-inner and post inner-to-outer", async () => {
		const s = await import("../src/utils/httpClientStore.js");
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
		const resolved = s.resolveRequestOps(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["COL-PRE", "F-PRE", "R-PRE"]);
		assert.deepEqual(printMessages(resolved.postOps), ["R-POST", "F-POST", "COL-POST"]);
	});

	it("request inheritPre false drops collection and folder pre", async () => {
		const s = await import("../src/utils/httpClientStore.js");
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
			inheritPre: false
		});
		const resolved = s.resolveRequestOps(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["R-PRE"]);
	});

	it("folder inheritPre false keeps folder and request but drops collection", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		s.updateCollection(colId, {preOps: [{type: "print", message: "COL-PRE"}]});
		const folder = s.createFolder({collectionId: colId, parentId: null, name: "api"});
		s.updateFolder(folder.id, {
			preOps: [{type: "print", message: "F-PRE"}],
			inheritPre: false
		});
		const req = s.createRequest({
			collectionId: colId,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {preOps: [{type: "print", message: "R-PRE"}]});
		const resolved = s.resolveRequestOps(req.id);
		assert.deepEqual(printMessages(resolved.preOps), ["F-PRE", "R-PRE"]);
	});
});
