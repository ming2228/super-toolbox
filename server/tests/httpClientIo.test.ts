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

	it("looksLikeOpenApi rejects gateway login json", async () => {
		const {looksLikeOpenApi} = await import("../src/utils/httpClientCodecOpenapi.js");
		assert.equal(
			looksLikeOpenApi({success: false, message: "登录已过期", code: 40001, result: null}),
			false
		);
		assert.equal(looksLikeOpenApi({swagger: "2.0", paths: {"/a": {get: {}}}}), true);
	});

	it("url import drops swagger2 basePath when it differs from the public context", async () => {
		const {parseOpenApiOrSwagger} = await import("../src/utils/httpClientCodecOpenapi.js");
		const col = parseOpenApiOrSwagger(
			{
				swagger: "2.0",
				info: {title: "oa"},
				host: "127.0.0.1",
				basePath: "/oa-boot",
				paths: {"/add": {get: {summary: "add"}}}
			},
			{includeSwaggerHost: false, publicContextPath: "/oa-test-boot"}
		);
		assert.equal(col.requests[0]!.url, "/add");
	});

	it("openapi path parameters become path[] and stay in the url", async () => {
		const {parseOpenApiOrSwagger} = await import("../src/utils/httpClientCodecOpenapi.js");
		const col = parseOpenApiOrSwagger({
			openapi: "3.0.3",
			info: {title: "oa"},
			paths: {
				"/oa/{id}": {
					get: {
						parameters: [{name: "id", in: "path", example: "1"}],
						responses: {"200": {description: "ok"}}
					}
				}
			}
		});
		assert.equal(col.requests[0]!.url, "/oa/{id}");
		assert.equal(col.requests[0]!.path?.[0]?.key, "id");
		assert.equal(col.requests[0]!.path?.[0]?.value, "1");
	});

	it("swagger2 formData file becomes multipart formItems", async () => {
		const {parseOpenApiOrSwagger} = await import("../src/utils/httpClientCodecOpenapi.js");
		const col = parseOpenApiOrSwagger({
			swagger: "2.0",
			info: {title: "oa", version: "1.0.0"},
			consumes: ["multipart/form-data"],
			paths: {
				"/upload": {
					post: {
						summary: "up",
						parameters: [{name: "file", in: "formData", type: "file", required: true}],
						responses: {"200": {description: "ok"}}
					}
				}
			}
		});
		const uploaded = col.requests[0]!;
		assert.equal(uploaded.bodyMode, "multipart");
		assert.equal(uploaded.formItems?.find((f) => f.key === "file")?.kind, "file");
	});

	it("swagger2 text-only formData becomes urlencoded formItems", async () => {
		const {parseOpenApiOrSwagger} = await import("../src/utils/httpClientCodecOpenapi.js");
		const col = parseOpenApiOrSwagger({
			swagger: "2.0",
			info: {title: "oa", version: "1.0.0"},
			paths: {
				"/form": {
					post: {
						summary: "form",
						parameters: [
							{name: "a", in: "formData", type: "string", default: "1"},
							{name: "b", in: "formData", type: "string"}
						],
						responses: {"200": {description: "ok"}}
					}
				}
			}
		});
		const form = col.requests[0]!;
		assert.equal(form.bodyMode, "urlencoded");
		assert.deepEqual(
			(form.formItems ?? []).map((f) => ({key: f.key, kind: f.kind, value: f.value})),
			[
				{key: "a", kind: "text", value: "1"},
				{key: "b", kind: "text", value: ""}
			]
		);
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
	it("strips context path already present on spec paths", async () => {
		const {bundleFromSwagger} = await import("../src/utils/httpClientSwaggerFetch.js");
		const bundle = bundleFromSwagger(
			{
				openapi: "3.0.3",
				info: {title: "mall"},
				paths: {
					"/mall-boot/orders": {get: {summary: "list"}},
					"/mall-boot": {get: {summary: "root"}},
					"/ping": {get: {summary: "ping"}},
					"/mall-boot-admin/x": {get: {summary: "other"}}
				}
			},
			"http://localhost:8090/mall-boot"
		);
		const col = bundle.collections[0];
		assert.equal(col.variables.find((v) => v.key === "baseUrl")?.value, "http://localhost:8090/mall-boot");
		const byName = Object.fromEntries(col.requests.map((r) => [r.name, r.url]));
		assert.equal(byName.list, "{{baseUrl}}/orders");
		assert.equal(byName.root, "{{baseUrl}}/");
		assert.equal(byName.ping, "{{baseUrl}}/ping");
		assert.equal(byName.other, "{{baseUrl}}/mall-boot-admin/x");
	});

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

	it("spring boot skips v3 login json and uses v2 api-docs", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const server = http.createServer((req, res) => {
			const path = String(req.url ?? "").split("?")[0];
			if (path === "/oa-test-boot/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(
					JSON.stringify({
						success: false,
						message: "很抱歉，登录已过期，请重新登录!",
						code: 40001,
						result: null
					})
				);
				return;
			}
			if (path === "/oa-test-boot/v2/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(
					JSON.stringify({
						swagger: "2.0",
						info: {title: "Jeecg-Boot"},
						host: "127.0.0.1",
						basePath: "/oa-boot",
						paths: {"/company/add": {get: {summary: "add"}}}
					})
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}/oa-test-boot`;
		try {
			const {importFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "Jeecg-Boot", action: "create"}]);
			const col = s.listCollections()[0];
			assert.equal(col.name, "Jeecg-Boot");
			const reqs = s.listRequestSummaries(col.id);
			assert.equal(reqs[0].url, "{{baseUrl}}/company/add");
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

	it("stores swagger source url so the collection can refresh in place", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		let paths: Record<string, unknown> = {"/ping": {get: {summary: "ping"}}};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "demo"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "demo", action: "create"}]);
			const col = s.listCollections()[0]!;
			assert.equal(col.swaggerSourceUrl, origin);
			s.putCollectionVar({collectionId: col.id, key: "token", value: "keep-me", isSecret: false});
			paths = {"/pong": {get: {summary: "pong"}}};
			await refreshFromUrl(col.id);
			const after = s.getCollection(col.id);
			assert.equal(after.id, col.id);
			assert.equal(after.name, "demo");
			assert.equal(after.swaggerSourceUrl, origin);
			const urls = s.listRequestSummaries(col.id).map((r) => r.url).sort();
			assert.deepEqual(urls, ["{{baseUrl}}/ping", "{{baseUrl}}/pong"]);
			const vars = s.listCollectionVars(col.id);
			assert.equal(vars.find((v) => v.key === "token")?.value, "keep-me");
			assert.equal(vars.find((v) => v.key === "baseUrl")?.value, origin);
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("refreshFromUrl keeps collection vars that reference other variables", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const paths: Record<string, unknown> = {"/ping": {get: {summary: "ping"}}};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "demo"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "demo", action: "create"}]);
			const col = s.listCollections()[0]!;
			s.putCollectionVar({collectionId: col.id, key: "baseUrl", value: "{{mallBaseUrl}}", isSecret: false});
			await refreshFromUrl(col.id);
			const vars = s.listCollectionVars(col.id);
			assert.equal(vars.find((v) => v.key === "baseUrl")?.value, "{{mallBaseUrl}}");
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("refreshFromUrl fetches the updated swaggerSourceUrl", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const makeServer = (paths: Record<string, unknown>) => {
			const server = http.createServer((req, res) => {
				if (req.url === "/v3/api-docs") {
					res.writeHead(200, {"content-type": "application/json"});
					res.end(JSON.stringify({openapi: "3.0.3", info: {title: "demo"}, paths}));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			return server;
		};
		const first = makeServer({"/old": {get: {summary: "old"}}});
		const second = makeServer({"/new": {get: {summary: "new"}}});
		await new Promise<void>((resolve) => first.listen(0, resolve));
		await new Promise<void>((resolve) => second.listen(0, resolve));
		const firstOrigin = `http://127.0.0.1:${(first.address() as {port: number}).port}`;
		const secondOrigin = `http://127.0.0.1:${(second.address() as {port: number}).port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(firstOrigin, [{kind: "collection", name: "demo", action: "create"}]);
			const col = s.listCollections()[0]!;
			s.setCollectionSwaggerSourceUrl(col.id, secondOrigin);
			await refreshFromUrl(col.id);
			assert.equal(s.getCollection(col.id).swaggerSourceUrl, secondOrigin);
			const urls = s.listRequestSummaries(col.id).map((r) => r.url).sort();
			assert.deepEqual(urls, ["{{baseUrl}}/new", "{{baseUrl}}/old"]);
		} finally {
			await new Promise<void>((resolve, reject) => first.close((e) => (e ? reject(e) : resolve())));
			await new Promise<void>((resolve, reject) => second.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("pruneSwaggerOrphans deletes local requests missing from the document", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		let paths: Record<string, unknown> = {
			"/ping": {get: {summary: "ping"}},
			"/keep": {get: {summary: "keep"}}
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "demo"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, previewSwaggerPrune, pruneSwaggerOrphans} = await import(
				"../src/utils/httpClientIo.js"
			);
			await importFromUrl(origin, [{kind: "collection", name: "demo", action: "create"}]);
			const col = s.listCollections()[0]!;
			s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "local extra",
				method: "GET",
				url: "{{baseUrl}}/local"
			});
			paths = {"/keep": {get: {summary: "keep"}}};
			const preview = await previewSwaggerPrune(col.id);
			assert.deepEqual(preview.map((p) => p.url).sort(), ["{{baseUrl}}/local", "{{baseUrl}}/ping"]);
			const keepId = s.listRequestSummaries(col.id).find((r) => r.url === "{{baseUrl}}/keep")!.id;
			const result = await pruneSwaggerOrphans(col.id);
			assert.equal(result.deleted, 2);
			const after = s.listRequestSummaries(col.id);
			assert.deepEqual(after.map((r) => r.url), ["{{baseUrl}}/keep"]);
			assert.equal(after[0]!.id, keepId);
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("refreshFromUrl keeps query values ops headers assertions and drops removed params", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		let paths: Record<string, unknown> = {
			"/echo": {
				get: {
					summary: "echo",
					parameters: [
						{name: "q", in: "query", schema: {type: "string"}},
						{name: "gone", in: "query", schema: {type: "string"}}
					]
				}
			}
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "keep"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "keep", action: "create"}]);
			const col = s.listCollections()[0]!;
			const reqId = s.listRequestSummaries(col.id)[0]!.id;
			s.updateRequest(reqId, {
				query: [
					{key: "q", value: "hello", enabled: true},
					{key: "gone", value: "x", enabled: true}
				],
				headers: [{key: "X-Token", value: "abc", enabled: true}],
				preOps: [{type: "wait", ms: 10}],
				postOps: [{type: "print", message: "done"}],
				assertions: [{type: "status", op: "eq", value: 200}]
			});
			const caseId = s.createRequestCase({
				requestId: reqId,
				name: "用例A",
				query: [
					{key: "q", value: "case-q", enabled: true},
					{key: "gone", value: "case-gone", enabled: true}
				],
				headers: [{key: "X-Case", value: "1", enabled: true}],
				preOps: [{type: "wait", ms: 5}],
				assertions: [{type: "status", op: "eq", value: 201}]
			}).id;
			paths = {
				"/echo": {
					get: {
						summary: "echo",
						parameters: [
							{name: "q", in: "query", schema: {type: "string"}},
							{name: "page", in: "query", schema: {type: "string"}}
						]
					}
				}
			};
			await refreshFromUrl(col.id);
			const afterId = s.listRequestSummaries(col.id)[0]!.id;
			assert.equal(afterId, reqId);
			const after = s.getRequest(afterId);
			assert.deepEqual(
				after.query.map((q) => ({key: q.key, value: q.value})),
				[
					{key: "q", value: "hello"},
					{key: "page", value: ""}
				]
			);
			assert.equal(after.headers.find((h) => h.key === "X-Token")?.value, "abc");
			assert.deepEqual(after.preOps, [{type: "wait", ms: 10}]);
			assert.deepEqual(after.postOps, [{type: "print", message: "done"}]);
			assert.deepEqual(after.assertions, [{type: "status", op: "eq", value: 200}]);
			const cse = s.getRequestCase(caseId);
			assert.equal(cse.id, caseId);
			assert.equal(cse.name, "用例A");
			assert.deepEqual(
				cse.query.map((q) => ({key: q.key, value: q.value})),
				[
					{key: "q", value: "case-q"},
					{key: "page", value: ""}
				]
			);
			assert.equal(cse.headers.find((h) => h.key === "X-Case")?.value, "1");
			assert.deepEqual(cse.preOps, [{type: "wait", ms: 5}]);
			assert.deepEqual(cse.assertions, [{type: "status", op: "eq", value: 201}]);
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("refreshFromUrl drops body fields removed from the spec and keeps remaining values", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const body = (properties: Record<string, unknown>) => ({
			post: {
				summary: "create",
				requestBody: {
					content: {
						"application/json": {
							schema: {type: "object", properties}
						}
					}
				}
			}
		});
		let paths: Record<string, unknown> = {
			"/item": body({a: {type: "string"}, b: {type: "string"}})
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "body"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "body", action: "create"}]);
			const col = s.listCollections()[0]!;
			const reqId = s.listRequestSummaries(col.id)[0]!.id;
			s.updateRequest(reqId, {
				bodyMode: "json",
				bodyText: JSON.stringify({a: "keep", b: "old", extra: 1})
			});
			paths = {"/item": body({a: {type: "string"}, c: {type: "string"}})};
			await refreshFromUrl(col.id);
			assert.equal(s.listRequestSummaries(col.id)[0]!.id, reqId);
			const after = s.getRequest(reqId);
			assert.equal(after.bodyMode, "json");
			assert.deepEqual(JSON.parse(after.bodyText), {a: "keep", c: ""});
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});


	it("refreshFromUrl keeps folder ops, collection sendRequest, and ids when tags move", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		let paths: Record<string, unknown> = {
			"/echo": {get: {summary: "echo", tags: ["old"]}}
		};
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({openapi: "3.0.3", info: {title: "move"}, paths}));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await importFromUrl(origin, [{kind: "collection", name: "move", action: "create"}]);
			const col = s.listCollections()[0]!;
			const folder = s.listFolders(col.id).find((f) => f.name === "old")!;
			s.updateFolder(folder.id, {
				preOps: [{type: "wait", ms: 7}],
				postOps: [{type: "print", message: "folder"}]
			});
			const reqId = s.listRequestSummaries(col.id)[0]!.id;
			s.updateCollection(col.id, {
				preOps: [{type: "sendRequest", requestId: reqId}]
			});
			paths = {
				"/echo": {get: {summary: "echo", tags: ["new"]}},
				"/fresh": {get: {summary: "fresh", tags: ["new"]}}
			};
			await refreshFromUrl(col.id);
			assert.equal(s.getCollection(col.id).id, col.id);
			assert.deepEqual(s.getCollection(col.id).preOps, [{type: "sendRequest", requestId: reqId}]);
			const afterReq = s.getRequest(reqId);
			assert.equal(afterReq.url, "{{baseUrl}}/echo");
			const newFolder = s.listFolders(col.id).find((f) => f.name === "new")!;
			assert.equal(afterReq.folderId, newFolder.id);
			const oldFolder = s.listFolders(col.id).find((f) => f.name === "old")!;
			assert.deepEqual(oldFolder.preOps, [{type: "wait", ms: 7}]);
			assert.deepEqual(oldFolder.postOps, [{type: "print", message: "folder"}]);
			const urls = s.listRequestSummaries(col.id).map((r) => r.url).sort();
			assert.deepEqual(urls, ["{{baseUrl}}/echo", "{{baseUrl}}/fresh"]);
			assert.ok(s.listRequestSummaries(col.id).some((r) => r.url === "{{baseUrl}}/fresh" && r.id !== reqId));
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});

	it("refreshFromUrl rejects a collection without swagger source", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("plain");
		const {refreshFromUrl} = await import("../src/utils/httpClientIo.js");
		await assert.rejects(
			() => refreshFromUrl(col.id),
			(err: unknown) => {
				const e = err as Error & {statusCode?: number};
				assert.equal(e.statusCode, 400);
				assert.match(e.message, /Swagger/);
				return true;
			}
		);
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

	it("fetches swagger docs with http basic auth and reuses stored credentials", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const http = await import("node:http");
		ensureVaultDb();
		const user = "admin";
		const pass = "soboring";
		const expected = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
		const server = http.createServer((req, res) => {
			if (req.url === "/v3/api-docs" || req.url === "/v2/api-docs") {
				if (req.headers.authorization !== expected) {
					res.writeHead(401, {"www-authenticate": 'Basic realm="swagger"'});
					res.end();
					return;
				}
				if (req.url === "/v3/api-docs") {
					res.writeHead(200, {"content-type": "application/json"});
					res.end(
						JSON.stringify({
							openapi: "3.0.3",
							info: {title: "secure"},
							paths: {"/ping": {get: {summary: "ping"}}}
						})
					);
					return;
				}
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const {port} = server.address() as {port: number};
		const origin = `http://127.0.0.1:${port}`;
		try {
			const {importFromUrl, refreshFromUrl} = await import("../src/utils/httpClientIo.js");
			await assert.rejects(
				() => importFromUrl(origin, [{kind: "collection", name: "secure", action: "create"}]),
				/文档需要账号密码/
			);
			await assert.rejects(
				() =>
					importFromUrl(origin, [{kind: "collection", name: "secure", action: "create"}], {
						username: user,
						password: "wrong"
					}),
				/账号或密码不正确/
			);
			await importFromUrl(origin, [{kind: "collection", name: "secure", action: "create"}], {
				username: user,
				password: pass
			});
			const col = s.listCollections()[0]!;
			assert.equal(col.swaggerBasicUsername, user);
			assert.equal(col.swaggerBasicPassword, pass);
			await refreshFromUrl(col.id);
			assert.deepEqual(
				s.listRequestSummaries(col.id).map((r) => r.url),
				["{{baseUrl}}/ping"]
			);
		} finally {
			await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		}
	});
});

describe("httpClient import overwrite", () => {
	it("keeps query values ops headers assertions like swagger refresh", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {writePortableBundle} = await import("../src/utils/httpClientPortable.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const created = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "echo",
			method: "GET",
			url: "{{baseUrl}}/echo",
			query: [
				{key: "q", value: "hello", enabled: true},
				{key: "gone", value: "x", enabled: true}
			],
			headers: [{key: "X-Token", value: "abc", enabled: true}],
			preOps: [{type: "wait", ms: 10}],
			postOps: [{type: "print", message: "done"}],
			assertions: [{type: "status", op: "eq", value: 200}]
		});
		const caseId = s.createRequestCase({
			requestId: created.id,
			name: "用例A",
			query: [
				{key: "q", value: "case-q", enabled: true},
				{key: "gone", value: "case-gone", enabled: true}
			],
			headers: [{key: "X-Case", value: "1", enabled: true}],
			preOps: [{type: "wait", ms: 5}],
			assertions: [{type: "status", op: "eq", value: 201}]
		}).id;
		writePortableBundle(
			{
				collections: [
					{
						name: "shop",
						headers: [],
						variables: [],
						folders: [],
						requests: [
							{
								name: "echo v2",
								method: "GET",
								url: "{{baseUrl}}/echo",
								query: [
									{key: "q", value: ""},
									{key: "page", value: ""}
								],
								headers: [],
								bodyMode: "none",
								bodyText: "",
								authMode: "none",
								auth: {},
								description: ""
							}
						]
					}
				],
				environments: []
			},
			[{kind: "collection", name: "shop", action: "overwrite"}]
		);
		assert.equal(s.listCollections()[0]!.id, col.id);
		const after = s.getRequest(created.id);
		assert.deepEqual(
			after.query.map((q) => ({key: q.key, value: q.value})),
			[
				{key: "q", value: "hello"},
				{key: "page", value: ""}
			]
		);
		assert.equal(after.headers.find((h) => h.key === "X-Token")?.value, "abc");
		assert.deepEqual(after.preOps, [{type: "wait", ms: 10}]);
		assert.deepEqual(after.postOps, [{type: "print", message: "done"}]);
		assert.deepEqual(after.assertions, [{type: "status", op: "eq", value: 200}]);
		const cse = s.getRequestCase(caseId);
		assert.deepEqual(
			cse.query.map((q) => ({key: q.key, value: q.value})),
			[
				{key: "q", value: "case-q"},
				{key: "page", value: ""}
			]
		);
		assert.equal(cse.headers.find((h) => h.key === "X-Case")?.value, "1");
		assert.deepEqual(cse.preOps, [{type: "wait", ms: 5}]);
		assert.deepEqual(cse.assertions, [{type: "status", op: "eq", value: 201}]);
	});
});

describe("httpClient portable sendRequest remap", () => {
	it("create import remaps sendRequest requestId and caseId onto new ids", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {collectionToPortable, writePortableBundle} = await import("../src/utils/httpClientPortable.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const login = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "login",
			method: "POST",
			url: "http://127.0.0.1/login"
		});
		const loginCase = s.createRequestCase({requestId: login.id, name: "ok"});
		s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "me",
			method: "GET",
			url: "http://127.0.0.1/me",
			preOps: [
				{type: "sendRequest", requestId: login.id, caseId: loginCase.id},
				{
					type: "ifBlock",
					branches: [
						{
							kind: "if",
							cond: {join: "and", items: []},
							ops: [{type: "sendRequest", requestId: login.id}]
						}
					]
				}
			]
		});
		s.updateCollection(col.id, {preOps: [{type: "sendRequest", requestId: login.id}]});
		const portable = collectionToPortable(col.id);
		const oldLoginId = login.id;
		s.deleteCollectionData(col.id);
		assert.throws(() => s.getRequest(oldLoginId));
		writePortableBundle(
			{collections: [portable], environments: []},
			[{kind: "collection", name: "shop", action: "create"}]
		);
		const imported = s.listCollections().find((c) => c.name === "shop")!;
		const summaries = s.listRequestSummaries(imported.id);
		const login2 = summaries.find((r) => r.name === "login")!;
		const me2 = s.getRequest(summaries.find((r) => r.name === "me")!.id);
		const send = me2.preOps[0] as {type: string; requestId: string; caseId?: string | null};
		assert.notEqual(login2.id, oldLoginId);
		assert.equal(send.requestId, login2.id);
		assert.equal(send.caseId, login2.cases.find((c) => c.name === "ok")?.id);
		s.getRequest(send.requestId);
		const nested = (me2.preOps[1] as {branches: {ops: {requestId: string}[]}[]}).branches[0].ops[0];
		assert.equal(nested.requestId, login2.id);
		assert.equal(
			(s.getCollection(imported.id).preOps[0] as {requestId: string}).requestId,
			login2.id
		);
	});
});

