import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-io-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {clearVaultSession, resetUnlockFailures} = await import("../src/utils/vaultSession.js");
	closeVaultDb();
	clearVaultSession();
	resetUnlockFailures();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("httpClientIo postman", () => {
	it("postman export omits skipInherit and round-trips url", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		const {readImportBytes} = await import("../src/utils/httpClientZip.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const folder = s.createFolder({collectionId: col.id, parentId: null, name: "orders"});
		s.updateFolder(folder.id, {skipInheritPre: [col.id]});
		s.createRequest({
			collectionId: col.id,
			folderId: folder.id,
			name: "list",
			method: "GET",
			url: "http://a/orders"
		});
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [],
			password: "123456",
			platform: "postman"
		});
		const files = await readImportBytes(bytes, "123456");
		const json = JSON.parse(files.find((f) => f.filename.endsWith(".postman_collection.json"))!.text);
		assert.equal(json.item[0].skipInheritPre, undefined);
		await s.deleteCollection(col.id);
		await importHttpClientZip(bytes, "123456", [{kind: "collection", name: "shop", action: "create"}], "postman");
		const imported = s.listCollections()[0];
		const reqs = s.listRequestSummaries(imported.id);
		assert.equal(reqs[0].url, "http://a/orders");
		assert.equal(reqs[0].cases.length, 0);
	});

	it("plain postman json imports without password", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {previewHttpClientZip, importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		ensureVaultDb();
		const text = JSON.stringify({
			info: {name: "plain", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
			item: [{name: "ping", request: {method: "GET", url: "http://x/ping"}}]
		});
		const bytes = new TextEncoder().encode(text);
		const preview = await previewHttpClientZip(bytes, "", "postman");
		assert.equal(preview.collections[0].name, "plain");
		await importHttpClientZip(bytes, "", [{kind: "collection", name: "plain", action: "create"}], "postman");
		assert.equal(s.listCollections()[0].name, "plain");
	});

	it("native import without password is rejected", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [],
			password: "123456",
			platform: "native"
		});
		await assert.rejects(
			() => importHttpClientZip(bytes, "", [{kind: "collection", name: "shop", action: "create"}], "native"),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
});
