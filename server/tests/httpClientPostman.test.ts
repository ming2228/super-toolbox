import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-postman-"));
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

async function seedShop() {
	const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
	const s = await import("../src/utils/httpClientStore.js");
	ensureVaultDb();
	const col = s.createCollection("shop");
	const folder = s.createFolder({collectionId: col.id, parentId: null, name: "orders"});
	s.createRequest({
		collectionId: col.id,
		folderId: folder.id,
		name: "list orders",
		method: "POST",
		url: "{{baseUrl}}/orders",
		query: [{key: "page", value: "1", enabled: true}],
		headers: [{key: "X-Shop", value: "1", enabled: true}],
		bodyMode: "json",
		bodyText: '{"ok":true}',
		authMode: "bearer",
		auth: {token: "{{token}}"},
		preScript: "pm.variables.set('x', '1');",
		postScript: "pm.test('status', function () {});"
	});
	s.putCollectionVar({
		collectionId: col.id,
		key: "baseUrl",
		value: "http://a",
		isSecret: false
	});
	const env = s.createEnvironment("dev");
	s.putEnvVar({
		environmentId: env.id,
		key: "token",
		value: "secret-token",
		isSecret: true
	});
	return {s, getVaultDb, col, env};
}

describe("httpClientPostman", () => {
	it("rejects password shorter than 6", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		ensureVaultDb();
		const col = s.createCollection("shop");
		await assert.rejects(
			() =>
				exportHttpClientZip({
					collectionIds: [col.id],
					environmentIds: [],
					password: "12345"
				}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		await assert.rejects(
			() => importHttpClientZip(new Uint8Array([1, 2, 3]), "12345", []),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});

	it("round-trips a collection and secret env var", async () => {
		const {s, getVaultDb, col, env} = await seedShop();
		const {exportHttpClientZip, previewHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");

		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [env.id],
			password: "123456"
		});
		assert.ok(bytes instanceof Uint8Array);
		assert.ok(bytes.length > 0);

		await s.deleteCollection(col.id);
		s.deleteEnvironment(env.id);
		const preview = await previewHttpClientZip(bytes, "123456");
		assert.equal(preview.collections.length, 1);
		assert.equal(preview.collections[0].name, "shop");
		assert.equal(preview.collections[0].conflict, false);
		assert.equal(preview.environments.length, 1);
		assert.equal(preview.environments[0].name, "dev");
		assert.equal(preview.environments[0].conflict, false);

		await importHttpClientZip(bytes, "123456", [
			{kind: "collection", name: "shop", action: "create"},
			{kind: "environment", name: "dev", action: "create"}
		]);

		const collections = s.listCollections();
		assert.equal(collections.length, 1);
		assert.equal(collections[0].name, "shop");
		const folders = s.listFolders(collections[0].id);
		assert.equal(folders.length, 1);
		assert.equal(folders[0].name, "orders");
		const reqRow = getVaultDb()
			.prepare(`SELECT id FROM http_request WHERE collection_id = ?`)
			.get(collections[0].id) as {id: string};
		const got = s.getRequest(reqRow.id);
		assert.equal(got.name, "list orders");
		assert.equal(got.method, "POST");
		assert.equal(got.url, "{{baseUrl}}/orders");
		assert.equal(got.folderId, folders[0].id);
		assert.deepEqual(got.query, [{key: "page", value: "1", enabled: true}]);
		assert.deepEqual(got.headers, [{key: "X-Shop", value: "1", enabled: true}]);
		assert.equal(got.bodyMode, "json");
		assert.equal(got.bodyText, '{"ok":true}');
		assert.equal(got.authMode, "bearer");
		assert.deepEqual(got.auth, {token: "{{token}}"});
		assert.equal(got.preScript, "pm.variables.set('x', '1');");
		assert.equal(got.postScript, "pm.test('status', function () {});");
		const colVars = s.listCollectionVars(collections[0].id);
		assert.equal(colVars[0].key, "baseUrl");
		assert.equal(colVars[0].value, "http://a");

		const environments = s.listEnvironments();
		assert.equal(environments.length, 1);
		assert.equal(environments[0].name, "dev");
		const vars = resolveMergedVars(collections[0].id, environments[0].id);
		assert.equal(vars.token, "secret-token");
		const listed = s.listEnvVars(environments[0].id);
		assert.equal(listed[0].value, "secret-token");
	});

	it("wrong password does not write", async () => {
		const {s, col, env} = await seedShop();
		const {exportHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [env.id],
			password: "123456"
		});
		await s.deleteCollection(col.id);
		s.deleteEnvironment(env.id);
		const n = s.listCollections().length;
		await assert.rejects(
			() => importHttpClientZip(bytes, "wrong-password", []),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /密钥|密码|失败/.test(e.message)
		);
		assert.equal(s.listCollections().length, n);
		assert.equal(s.listEnvironments().length, 0);
	});

	it("preview marks existing names as conflict; skip/overwrite/rename", async () => {
		const {s, col, env} = await seedShop();
		const {exportHttpClientZip, previewHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [env.id],
			password: "123456"
		});

		const preview = await previewHttpClientZip(bytes, "123456");
		assert.equal(preview.collections[0].conflict, true);
		assert.equal(preview.environments[0].conflict, true);

		await importHttpClientZip(bytes, "123456", [
			{kind: "collection", name: "shop", action: "skip"},
			{kind: "environment", name: "dev", action: "skip"}
		]);
		assert.equal(s.listCollections().length, 1);
		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const skippedReq = getVaultDb()
			.prepare(`SELECT id FROM http_request WHERE collection_id = ?`)
			.get(col.id) as {id: string};
		assert.equal(s.getRequest(skippedReq.id).name, "list orders");

		s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "local only",
			method: "GET",
			url: "/local"
		});
		await importHttpClientZip(bytes, "123456", [
			{kind: "collection", name: "shop", action: "overwrite"},
			{kind: "environment", name: "dev", action: "overwrite"}
		]);
		assert.equal(s.listCollections().length, 1);
		const overwritten = s.listCollections()[0];
		const names = getVaultDb()
			.prepare(`SELECT name FROM http_request WHERE collection_id = ?`)
			.all(overwritten.id) as {name: string}[];
		assert.deepEqual(names.map((r) => r.name).sort(), ["list orders", "local only"]);
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		const envId = s.listEnvironments().find((e) => e.name === "dev")!.id;
		assert.equal(resolveMergedVars(overwritten.id, envId).token, "secret-token");

		await importHttpClientZip(bytes, "123456", [
			{kind: "collection", name: "shop", action: "rename", suffix: "bak"},
			{kind: "environment", name: "dev", action: "rename", suffix: "bak"}
		]);
		assert.deepEqual(s.listCollections().map((c) => c.name).sort(), ["shop", "shop-bak"]);
		assert.deepEqual(s.listEnvironments().map((e) => e.name).sort(), ["dev", "dev-bak"]);
	});

	it("round-trips collection headers and folder/request skip lists", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {exportHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.updateCollection(col.id, {
			headers: [{key: "Authorization", value: "Bearer {{token}}", enabled: true}]
		});
		const folder = s.createFolder({collectionId: col.id, parentId: null, name: "orders"});
		s.updateFolder(folder.id, {
			headers: [{key: "X-Folder", value: "1", enabled: true}],
			skipInheritPre: [col.id],
			skipInheritHeaders: [col.id]
		});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: folder.id,
			name: "list",
			method: "GET",
			url: "/orders"
		});
		s.updateRequest(req.id, {
			skipInheritPre: [col.id, folder.id],
			skipInheritHeaders: [col.id]
		});

		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [],
			password: "123456"
		});
		await s.deleteCollection(col.id);

		await importHttpClientZip(bytes, "123456", [
			{kind: "collection", name: "shop", action: "create"}
		]);

		const imported = s.listCollections()[0];
		assert.deepEqual(imported.headers, [
			{key: "Authorization", value: "Bearer {{token}}", enabled: true}
		]);
		const folders = s.listFolders(imported.id);
		assert.equal(folders.length, 1);
		assert.deepEqual(folders[0].headers, [{key: "X-Folder", value: "1", enabled: true}]);
		assert.deepEqual(folders[0].skipInheritPre, [imported.id]);
		assert.deepEqual(folders[0].skipInheritPost, []);
		assert.deepEqual(folders[0].skipInheritHeaders, [imported.id]);
		const requests = s.listRequestSummaries(imported.id);
		assert.equal(requests.length, 1);
		const importedReq = s.getRequest(requests[0].id);
		assert.deepEqual(importedReq.skipInheritPre, [imported.id, folders[0].id]);
		assert.deepEqual(importedReq.skipInheritPost, []);
		assert.deepEqual(importedReq.skipInheritHeaders, [imported.id]);
	});

	it("no-conflict item rejects skip; rename suffix required; transaction rolls back", async () => {
		const {s, col, env} = await seedShop();
		const {exportHttpClientZip, importHttpClientZip} = await import(
			"../src/utils/httpClientPostman.js"
		);
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [env.id],
			password: "123456"
		});
		await s.deleteCollection(col.id);
		s.deleteEnvironment(env.id);

		await assert.rejects(
			() =>
				importHttpClientZip(bytes, "123456", [
					{kind: "collection", name: "shop", action: "skip"},
					{kind: "environment", name: "dev", action: "create"}
				]),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		assert.equal(s.listCollections().length, 0);
		assert.equal(s.listEnvironments().length, 0);

		s.createCollection("shop");
		s.createCollection("shop-bak");
		await assert.rejects(
			() =>
				importHttpClientZip(bytes, "123456", [
					{kind: "collection", name: "shop", action: "rename", suffix: "bak"},
					{kind: "environment", name: "dev", action: "create"}
				]),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /改名后的名称已存在/.test(e.message)
		);
		assert.deepEqual(s.listCollections().map((c) => c.name).sort(), ["shop", "shop-bak"]);
		assert.equal(s.listEnvironments().length, 0);

		await assert.rejects(
			() =>
				importHttpClientZip(bytes, "123456", [
					{kind: "collection", name: "shop", action: "rename"},
					{kind: "environment", name: "dev", action: "create"}
				]),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /请填写改名后缀/.test(e.message)
		);
		assert.equal(s.listEnvironments().length, 0);
	});

	it("native export files use nt-collection suffix", async () => {
		const {col} = await seedShop();
		const {exportHttpClientZip} = await import("../src/utils/httpClientIo.js");
		const {readImportBytes} = await import("../src/utils/httpClientZip.js");
		const bytes = await exportHttpClientZip({
			collectionIds: [col.id],
			environmentIds: [],
			password: "123456",
			platform: "native"
		});
		const files = await readImportBytes(bytes, "123456");
		assert.equal(files.some((f) => f.filename.endsWith(".nt-collection.json")), true);
	});

	it("rejects unsupported export platform", async () => {
		const {col} = await seedShop();
		const {exportHttpClientZip} = await import("../src/utils/httpClientIo.js");
		await assert.rejects(
			() =>
				exportHttpClientZip({
					collectionIds: [col.id],
					environmentIds: [],
					password: "123456",
					platform: "insomnia" as "native"
				}),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "不支持的平台"
		);
	});

	it("postman formdata file items become formItems kind file", async () => {
		const {postmanDecode} = await import("../src/utils/httpClientCodecPostman.js");
		const bundle = postmanDecode([
			{
				filename: "a.postman_collection.json",
				text: JSON.stringify({
					info: {
						name: "c",
						schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
					},
					item: [
						{
							name: "up",
							request: {
								method: "POST",
								url: "http://x/up",
								body: {
									mode: "formdata",
									formdata: [
										{key: "file", type: "file", src: "a.png"},
										{key: "note", type: "text", value: "hi"}
									]
								}
							}
						}
					]
				})
			}
		]);
		const req = bundle.collections[0]!.requests[0]!;
		assert.equal(req.bodyMode, "multipart");
		assert.equal(req.formItems?.find((f) => f.key === "file")?.kind, "file");
		assert.equal(req.formItems?.find((f) => f.key === "note")?.value, "hi");
	});

	it("portable import persists non-empty stable formItems ids", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {postmanDecode} = await import("../src/utils/httpClientCodecPostman.js");
		const {writePortableBundle} = await import("../src/utils/httpClientPortable.js");
		ensureVaultDb();
		const bundle = postmanDecode([
			{
				filename: "a.postman_collection.json",
				text: JSON.stringify({
					info: {
						name: "upload",
						schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
					},
					item: [
						{
							name: "up",
							request: {
								method: "POST",
								url: "http://x/up",
								body: {
									mode: "formdata",
									formdata: [
										{key: "file", type: "file", src: "a.png"},
										{key: "note", type: "text", value: "hi"}
									]
								}
							}
						}
					]
				})
			}
		]);
		writePortableBundle(bundle, [{kind: "collection", name: "upload", action: "create"}]);
		const imported = s.listCollections().find((c) => c.name === "upload");
		assert.ok(imported);
		const summary = s.listRequestSummaries(imported.id)[0];
		assert.ok(summary);
		const first = s.getRequest(summary.id);
		assert.ok(first.formItems.length >= 2);
		for (const item of first.formItems) {
			assert.ok(item.id && String(item.id).trim(), `expected non-empty formItem id for key=${item.key}`);
		}
		const ids = first.formItems.map((f) => f.id);
		const second = s.getRequest(summary.id);
		assert.deepEqual(
			second.formItems.map((f) => f.id),
			ids
		);
	});
});
