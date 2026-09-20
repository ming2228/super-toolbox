import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-prerun-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function printMessage(op: {type: string; message?: string}): string {
	return op.message ?? "";
}

describe("httpClientLoadtestPreRun", () => {
	it("lists collection then request and aligns preRun overlay", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {listPreOpChain} = await import("../src/utils/httpClientInherit.js");
		const {alignPreRun, enabledOps, preRunKey} = await import(
			"../src/utils/httpClientLoadtestPreRun.js"
		);
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {preOps: [{type: "print", message: "COL-PRE"}]});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://127.0.0.1/ping"
		});
		s.updateRequest(req.id, {preOps: [{type: "print", message: "R-PRE"}]});

		const chain = listPreOpChain(req.id);
		assert.equal(chain.length, 2);
		assert.equal(chain[0]!.source, "collection");
		assert.equal(chain[0]!.sourceId, col.id);
		assert.equal(chain[0]!.sourceName, "shop");
		assert.equal(chain[0]!.opIndex, 0);
		assert.equal(chain[0]!.fingerprint, JSON.stringify(chain[0]!.op));
		assert.equal(printMessage(chain[0]!.op), "COL-PRE");
		assert.equal(chain[1]!.source, "request");
		assert.equal(chain[1]!.sourceId, req.id);
		assert.equal(chain[1]!.sourceName, "ping");
		assert.equal(chain[1]!.opIndex, 0);
		assert.equal(printMessage(chain[1]!.op), "R-PRE");

		const localOps = [{id: "op1", type: "wait" as const, ms: 1}];
		const aligned = alignPreRun(chain, localOps, []);
		assert.equal(aligned.entries.length, 3);
		assert.ok(aligned.entries.every((e) => e.enabled === true && e.frequency === "every-iter"));
		assert.equal(
			aligned.entries[0]!.key,
			preRunKey({source: "collection", sourceId: col.id, opIndex: 0})
		);
		assert.equal(
			aligned.entries[1]!.key,
			preRunKey({source: "request", sourceId: req.id, opIndex: 0})
		);
		assert.equal(aligned.entries[2]!.source, "step");
		assert.equal(
			aligned.entries[2]!.key,
			preRunKey({source: "step", sourceId: "op1", opIndex: 0})
		);
		assert.equal(
			aligned.entries.some((e) => e.sourceId === "gone"),
			false
		);

		const previous = aligned.entries.map((e) =>
			e.source === "collection" && e.opIndex === 0 ? {...e, frequency: "once-all" as const} : e
		);
		previous.push({
			key: "folder:gone:0",
			source: "folder",
			sourceId: "gone",
			opIndex: 0,
			enabled: false,
			frequency: "once-vu"
		});

		s.updateCollection(col.id, {
			preOps: [
				{type: "print", message: "COL-PRE"},
				{type: "print", message: "COL-PRE-2"}
			]
		});
		const chain2 = listPreOpChain(req.id);
		assert.equal(chain2.length, 3);
		assert.equal(printMessage(chain2[1]!.op), "COL-PRE-2");
		const aligned2 = alignPreRun(chain2, localOps, previous);
		assert.equal(aligned2.inheritChanged, true);
		assert.equal(
			aligned2.entries.some((e) => e.sourceId === "gone"),
			false
		);
		const col0 = aligned2.entries.find((e) => e.source === "collection" && e.opIndex === 0);
		const col1 = aligned2.entries.find((e) => e.source === "collection" && e.opIndex === 1);
		assert.equal(col0?.frequency, "once-all");
		assert.equal(col0?.enabled, true);
		assert.equal(col1?.frequency, "every-iter");
		assert.equal(col1?.enabled, true);

		const onceAll = enabledOps(chain2, localOps, aligned2.entries, "once-all");
		assert.deepEqual(onceAll.map(printMessage), ["COL-PRE"]);

		const disabled = aligned2.entries.map((e) =>
			e.source === "collection" && e.opIndex === 0 ? {...e, enabled: false} : e
		);
		assert.deepEqual(enabledOps(chain2, localOps, disabled, "once-all"), []);
	});

	it("listPreOpChain respects skipInheritPre like resolveRequestInherit", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {listPreOpChain} = await import("../src/utils/httpClientInherit.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {preOps: [{type: "print", message: "COL-PRE"}]});
		const folder = s.createFolder({collectionId: col.id, parentId: null, name: "api"});
		s.updateFolder(folder.id, {
			preOps: [{type: "print", message: "F-PRE"}],
			skipInheritPre: [col.id]
		});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: folder.id,
			name: "get",
			method: "GET",
			url: "http://127.0.0.1/"
		});
		s.updateRequest(req.id, {preOps: [{type: "print", message: "R-PRE"}]});

		const skippedByFolder = listPreOpChain(req.id);
		assert.deepEqual(skippedByFolder.map((item) => printMessage(item.op)), ["F-PRE", "R-PRE"]);
		assert.deepEqual(
			skippedByFolder.map((item) => item.source),
			["folder", "request"]
		);

		s.updateRequest(req.id, {skipInheritPre: [col.id, folder.id]});
		const skippedByRequest = listPreOpChain(req.id);
		assert.deepEqual(skippedByRequest.map((item) => printMessage(item.op)), ["R-PRE"]);
		assert.equal(skippedByRequest[0]!.source, "request");
	});

	it("listPreOpChain appends case ops after request", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {listPreOpChain} = await import("../src/utils/httpClientInherit.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {preOps: [{type: "print", message: "COL-PRE"}]});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://127.0.0.1/ping"
		});
		s.updateRequest(req.id, {preOps: [{type: "print", message: "R-PRE"}]});
		const cse = s.createRequestCase({
			requestId: req.id,
			name: "c1",
			preOps: [{type: "print", message: "C-PRE"}]
		});
		const chain = listPreOpChain(req.id, cse.id);
		assert.deepEqual(
			chain.map((item) => item.source),
			["collection", "request", "case"]
		);
		assert.equal(chain[2]!.sourceId, cse.id);
		assert.equal(chain[2]!.sourceName, "c1");
		assert.equal(printMessage(chain[2]!.op), "C-PRE");
		assert.equal(chain[2]!.fingerprint, JSON.stringify(chain[2]!.op));
	});

	it("lists collection then request post ops", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {listPostOpChain} = await import("../src/utils/httpClientInherit.js");
		const {alignPreRun, enabledOps} = await import("../src/utils/httpClientLoadtestPreRun.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {postOps: [{type: "print", message: "COL-POST"}]});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://127.0.0.1/ping"
		});
		s.updateRequest(req.id, {postOps: [{type: "print", message: "R-POST"}]});
		const chain = listPostOpChain(req.id);
		assert.equal(chain.length, 2);
		assert.equal(chain[0]!.source, "collection");
		assert.equal((chain[0]!.op as {message?: string}).message, "COL-POST");
		assert.equal((chain[1]!.op as {message?: string}).message, "R-POST");
		const local = [{id: "p1", type: "print" as const, message: "STEP-POST"}];
		const aligned = alignPreRun(chain, local, []);
		assert.equal(enabledOps(chain, local, aligned.entries, "every-iter").length, 3);
	});

	it("inheritChanged is true when fingerprint changes at the same key", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {listPreOpChain} = await import("../src/utils/httpClientInherit.js");
		const {alignPreRun} = await import("../src/utils/httpClientLoadtestPreRun.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {preOps: [{type: "print", message: "COL-PRE"}]});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://127.0.0.1/ping"
		});
		const chain = listPreOpChain(req.id);
		const aligned = alignPreRun(chain, [], []);
		assert.equal(aligned.inheritChanged, true);
		const same = alignPreRun(chain, [], aligned.entries);
		assert.equal(same.inheritChanged, false);
		s.updateCollection(col.id, {preOps: [{type: "print", message: "COL-PRE-CHANGED"}]});
		const chain2 = listPreOpChain(req.id);
		assert.equal(chain2.length, chain.length);
		assert.equal(chain2[0]!.sourceId, chain[0]!.sourceId);
		assert.equal(chain2[0]!.opIndex, 0);
		const changed = alignPreRun(chain2, [], aligned.entries);
		assert.equal(changed.inheritChanged, true);
	});
});
