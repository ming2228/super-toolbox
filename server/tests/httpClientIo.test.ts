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

	it("native import of unmatched zip is rejected", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		const {writeEncryptedZip} = await import("../src/utils/httpClientZip.js");
		ensureVaultDb();
		const bytes = await writeEncryptedZip([{name: "foo.json", text: "{}"}], "123456");
		await assert.rejects(
			() => importHttpClientZip(bytes, "123456", [], "native"),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "不是 native 格式"
		);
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

describe("httpClientIo openapi", () => {
	it("openapi export writes one file per collection and no env", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		const {readImportBytes} = await import("../src/utils/httpClientZip.js");
		ensureVaultDb();
		const a = s.createCollection("a");
		const b = s.createCollection("b");
		s.createRequest({collectionId: a.id, folderId: null, name: "ga", method: "GET", url: "/a"});
		const fb = s.createFolder({collectionId: b.id, parentId: null, name: "订单"});
		const nested = s.createFolder({collectionId: b.id, parentId: fb.id, name: "列表"});
		s.createRequest({
			collectionId: b.id,
			folderId: nested.id,
			name: "list",
			method: "GET",
			url: "/orders"
		});
		const env = s.createEnvironment("dev");
		const bytes = await exportHttpClientZip({
			collectionIds: [a.id, b.id],
			environmentIds: [env.id],
			password: "123456",
			platform: "openapi"
		});
		const files = await readImportBytes(bytes, "123456");
		assert.equal(files.filter((f) => f.filename.endsWith(".openapi.json")).length, 2);
		assert.equal(files.some((f) => /environment/i.test(f.filename)), false);
		await s.deleteCollection(a.id);
		await s.deleteCollection(b.id);
		await importHttpClientZip(
			bytes,
			"123456",
			[
				{kind: "collection", name: "a", action: "create"},
				{kind: "collection", name: "b", action: "create"}
			],
			"openapi"
		);
		const colB = s.listCollections().find((c) => c.name === "b")!;
		const folders = s.listFolders(colB.id);
		assert.equal(folders.some((f) => f.name === "订单"), true);
		assert.equal(folders.some((f) => f.name === "列表"), true);
	});

	it("swagger2 host and basePath appear in request url", async () => {
		const {parseOpenApiOrSwagger} = await import("../src/utils/httpClientCodecOpenapi.js");
		const col = parseOpenApiOrSwagger({
			swagger: "2.0",
			info: {title: "pets", version: "1.0.0"},
			host: "api.example.com",
			basePath: "/v1",
			paths: {
				"/pets": {
					get: {summary: "list pets", responses: {"200": {description: "ok"}}}
				}
			}
		});
		assert.equal(col.requests.length, 1);
		assert.equal(col.requests[0]!.url, "api.example.com/v1/pets");
		assert.match(col.requests[0]!.url, /api\.example\.com/);
	});
});

describe("httpClientIo apifox", () => {
	it("apifox export writes x-apifox-folder and imports the tree", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import("../src/utils/httpClientIo.js");
		const {readImportBytes} = await import("../src/utils/httpClientZip.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const folder = s.createFolder({collectionId: col.id, parentId: null, name: "订单"});
		s.createRequest({
			collectionId: col.id,
			folderId: folder.id,
			name: "list",
			method: "GET",
			url: "/orders"
		});
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [],
			password: "123456",
			platform: "apifox"
		});
		const files = await readImportBytes(bytes, "123456");
		const doc = JSON.parse(files.find((f) => f.filename.endsWith(".apifox.json"))!.text);
		const op = doc.paths["/orders"].get;
		assert.equal(op["x-apifox-folder"], "订单");
		await s.deleteCollection(col.id);
		await importHttpClientZip(bytes, "123456", [{kind: "collection", name: "shop", action: "create"}], "apifox");
		const imported = s.listCollections()[0];
		assert.equal(s.listFolders(imported.id)[0].name, "订单");
	});
});

describe("httpClientIo spring boot", () => {
	it("spring boot fetch uses v3 then rewrites baseUrl", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const doc = {
			openapi: "3.0.3",
			info: {title: "demo"},
			paths: {"/ping": {get: {summary: "ping"}}}
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify(doc));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "demo", action: "create"}]);
			const col = s.listCollections()[0];
			assert.equal(col.name, "demo");
			const vars = s.listCollectionVars(col.id);
			assert.equal(vars.find((v) => v.key === "baseUrl")?.value, origin);
			const reqs = s.listRequestSummaries(col.id);
			assert.equal(reqs[0].url, "{{baseUrl}}/ping");
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("spring boot swagger2 uses spec path not document host", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const doc = {
			swagger: "2.0",
			host: "localhost:8080",
			basePath: "/api",
			paths: {"/hi": {get: {}}},
			info: {title: "v2host"}
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v2/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify(doc));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "v2host", action: "create"}]);
			const col = s.listCollections()[0];
			assert.equal(col.name, "v2host");
			const reqs = s.listRequestSummaries(col.id);
			assert.equal(reqs[0].url, "{{baseUrl}}/api/hi");
			assert.equal(/localhost/.test(reqs[0].url), false);
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("spring boot falls back to v2 api-docs", async () => {
		const http = await import("node:http");
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const doc = {swagger: "2.0", info: {title: "v2"}, paths: {"/hi": {get: {}}}};
		const server = http.createServer((req, res) => {
			if (req.url === "/v2/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify(doc));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		try {
			const {importFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(`http://127.0.0.1:${port}`, [
				{kind: "collection", name: "v2", action: "create"}
			]);
			assert.equal(s.listCollections()[0].name, "v2");
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});
});
