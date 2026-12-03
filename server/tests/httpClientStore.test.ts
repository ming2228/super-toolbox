import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-client-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("httpClientStore", () => {
	it("migrates legacy send logs and encrypts saved responses through vault key changes", async () => {
		const {default: Database} = await import("better-sqlite3");
		const {ensureVaultDb, VAULT_DB_FILENAME} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/httpClientStore.js");
		const vault = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const oldDb = new Database(path.join(tmp, VAULT_DB_FILENAME));
		oldDb.exec(`
			CREATE TABLE http_send_log (
				id TEXT PRIMARY KEY, method TEXT NOT NULL, url TEXT NOT NULL, status INTEGER,
				duration_ms INTEGER, created_at INTEGER NOT NULL, snapshot_json TEXT
			);
			INSERT INTO http_send_log VALUES ('legacy', 'GET', 'https://example.invalid', 200, 2, 1, NULL);
		`);
		oldDb.close();
		const db = ensureVaultDb();
		assert.equal(store.listSendLogs()[0]?.id, "legacy");
		assert.equal(store.getLatestSendResponse("request", null), null);

		const actualRequest = {method: "GET", url: "https://example.invalid", headers: {}, body: ""};
		const response = {
			status: 200, durationMs: 3, headers: {}, body: "private-response", truncated: false,
			tests: [], logs: [], actualRequest, preRequests: [], postRequests: []
		};
		const historyEntry = {
			method: actualRequest.method, url: actualRequest.url, status: 200, durationMs: 3,
			snapshot: {...actualRequest, collectionId: "collection", bodyMode: "none" as const},
			source: {requestId: "request", caseId: null, response}
		};
		store.appendSendLog(historyEntry);
		const row = db.prepare("SELECT response_enc FROM http_send_log WHERE request_id = ?").get("request") as {response_enc: string};
		assert.ok(row.response_enc);
		assert.ok(!row.response_enc.includes(response.body));
		assert.deepEqual(store.getLatestSendResponse("request", null), response);

		try {
			vault.setUserKey({key: "old-key", confirmKey: "old-key", idleTimeout: 1, idleUnit: "hours"});
			vault.modifyUserKey({oldKey: "old-key", newKey: "next-key", confirmNewKey: "next-key"});
			assert.deepEqual(store.getLatestSendResponse("request", null), response);
			clearVaultSession();
			assert.throws(() => store.getLatestSendResponse("request", null), {vaultLocked: true});
			store.appendSendLog(historyEntry);
			assert.equal(store.getLatestSendResponse("request", null), null);
			vault.resetToDefaultKey({oldKey: "next-key"});
			const remaining = db.prepare("SELECT COUNT(*) AS count FROM http_send_log WHERE response_enc IS NOT NULL").get();
			assert.deepEqual(remaining, {count: 0});
			assert.equal(store.listSendLogs().length, 3);
		} finally {
			clearVaultSession();
		}
	});

	it("creates a collection and a root request, get returns body fields", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		assert.equal(col.mockPort, 18080);
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "list orders",
			method: "GET",
			url: "{{baseUrl}}/orders"
		});
		const got = s.getRequest(req.id);
		assert.equal(got.method, "GET");
		assert.equal(got.bodyMode, "none");
		assert.equal(got.authMode, "none");
	});

	it("collectionToPortable includes request and case ids", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {collectionToPortable} = await import("../src/utils/httpClientPortable.js");
		ensureVaultDb();
		const col = s.createCollection("portable-ids");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "echo",
			method: "GET",
			url: "{{baseUrl}}/echo"
		});
		const cse = s.createRequestCase({requestId: req.id, name: "用例A"});
		const portable = collectionToPortable(col.id);
		assert.equal(portable.native?.id, col.id);
		assert.equal(portable.requests[0]?.native?.id, req.id);
		assert.equal(portable.requests[0]?.native?.cases.find((c) => c.name === "用例A")?.id, cse.id);
	});

	it("rejects duplicate collection names", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		s.createCollection("a");
		assert.throws(
			() => s.createCollection("a"),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /已存在|重名|400/.test(e.message)
		);
	});

	it("lists and renames collections; rename conflict is 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const a = s.createCollection("alpha");
		s.createCollection("beta");
		assert.equal(a.mockEnabled, false);
		const listed = s.listCollections();
		assert.equal(listed.length, 2);
		assert.ok(listed.some((c) => c.name === "alpha" && c.id === a.id));
		const renamed = s.renameCollection(a.id, "gamma");
		assert.equal(renamed.name, "gamma");
		assert.throws(
			() => s.renameCollection(a.id, "beta"),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /已存在|重名/.test(e.message)
		);
	});

	it("createRequest defaults empty json, empty scripts, null example status", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("defaults");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://x/ping"
		});
		assert.deepEqual(req.query, []);
		assert.deepEqual(req.headers, []);
		assert.equal(req.bodyText, "");
		assert.deepEqual(req.auth, {});
		assert.equal(req.preScript, "");
		assert.equal(req.postScript, "");
		assert.equal(req.exampleStatus, null);
		assert.equal(req.timeoutMs, 30000);
		assert.equal(req.folderId, null);
	});

	it("updates and deletes a request", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("upd");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "old",
			method: "GET",
			url: "http://x/a"
		});
		const updated = s.updateRequest(req.id, {
			name: "new",
			method: "POST",
			url: "http://x/b",
			bodyMode: "json",
			bodyText: '{"ok":true}',
			authMode: "bearer",
			auth: {token: "t"},
			timeoutMs: 5000,
			exampleStatus: 201,
			exampleBody: '{"n":1}'
		});
		assert.equal(updated.name, "new");
		assert.equal(updated.method, "POST");
		assert.equal(updated.bodyMode, "json");
		assert.equal(updated.bodyText, '{"ok":true}');
		assert.equal(updated.authMode, "bearer");
		assert.deepEqual(updated.auth, {token: "t"});
		assert.equal(updated.timeoutMs, 5000);
		assert.equal(updated.exampleStatus, 201);
		assert.equal(updated.exampleBody, '{"n":1}');
		const withExample = s.updateRequest(req.id, {bodyExample: '{"sample":true}'});
		assert.equal(withExample.bodyExample, '{"sample":true}');
		assert.equal(withExample.exampleBody, '{"n":1}');
		s.deleteRequest(req.id);
		assert.throws(
			() => s.getRequest(req.id),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
	});

	it("creates nested folders, lists them, cascade-deletes subtree and requests", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("tree");
		const root = s.createFolder({collectionId: col.id, parentId: null, name: "orders"});
		const nested = s.createFolder({collectionId: col.id, parentId: root.id, name: "paid"});
		const nestedReq = s.createRequest({
			collectionId: col.id,
			folderId: nested.id,
			name: "get paid",
			method: "GET",
			url: "/paid"
		});
		const rootReq = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "root req",
			method: "GET",
			url: "/"
		});
		const folders = s.listFolders(col.id);
		assert.equal(folders.length, 2);
		assert.equal(folders.find((f) => f.id === nested.id)?.parentId, root.id);
		s.deleteFolder(root.id);
		assert.equal(s.listFolders(col.id).length, 0);
		assert.throws(
			() => s.getRequest(nestedReq.id),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
		assert.equal(s.getRequest(rootReq.id).name, "root req");
	});

	it("deleteCollection cascades folders, requests, and collection vars table rows", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("gone");
		const folder = s.createFolder({collectionId: col.id, parentId: null, name: "f"});
		const req = s.createRequest({
			collectionId: col.id,
			folderId: folder.id,
			name: "r",
			method: "GET",
			url: "/"
		});
		getVaultDb()
			.prepare(
				`INSERT INTO http_collection_var (id, collection_id, key, value, value_enc, is_secret, update_at)
				 VALUES ('var1', ?, 'k', 'v', '', 0, 1)`
			)
			.run(col.id);
		await s.deleteCollection(col.id);
		assert.equal(s.listCollections().length, 0);
		assert.throws(
			() => s.listFolders(col.id),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
		assert.throws(
			() => s.getRequest(req.id),
			(e: Error & {statusCode?: number}) => e.statusCode === 404
		);
		const vars = getVaultDb()
			.prepare(`SELECT id FROM http_collection_var WHERE collection_id = ?`)
			.all(col.id);
		assert.equal(vars.length, 0);
	});

	it("creates environments, unique names, active pointer, and delete", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		assert.equal(s.getActiveEnvironmentId(), null);
		const env = s.createEnvironment("dev");
		assert.equal(env.cookieAuto, true);
		s.createEnvironment("prod");
		assert.throws(
			() => s.createEnvironment("dev"),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /已存在|重名|400/.test(e.message)
		);
		assert.equal(s.listEnvironments().length, 2);
		s.setActiveEnvironment(env.id);
		assert.equal(s.getActiveEnvironmentId(), env.id);
		s.deleteEnvironment(env.id);
		assert.equal(s.getActiveEnvironmentId(), null);
		assert.equal(s.listEnvironments().length, 1);
	});

	it("updateRequestCase ignores method and url", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "login",
			method: "GET",
			url: "http://127.0.0.1/req"
		});
		const cse = s.getRequestCase(s.listRequestSummaries(col.id)[0].cases[0].id);
		const updated = s.updateRequestCase(cse.id, {method: "POST", url: "http://127.0.0.1/case"});
		assert.equal(updated.method, "GET");
		assert.equal(updated.url, "http://127.0.0.1/req");
		const row = getVaultDb()
			.prepare(`SELECT method, url FROM http_request_case WHERE id = ?`)
			.get(cse.id) as {method: string; url: string};
		assert.equal(row.method, "GET");
		assert.equal(row.url, "http://127.0.0.1/req");
	});

	it("updateRequest method and url write through to all cases", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "login",
			method: "GET",
			url: "http://127.0.0.1/req"
		});
		s.createRequestCase({requestId: req.id, name: "alt"});
		s.updateRequest(req.id, {method: "POST", url: "http://127.0.0.1/v2"});
		for (const summary of s.listRequestSummaries(col.id)[0].cases) {
			const cse = s.getRequestCase(summary.id);
			assert.equal(cse.method, "POST");
			assert.equal(cse.url, "http://127.0.0.1/v2");
		}
	});

	it("migrateHttpCaseMethodUrl copies request method and url onto cases", async () => {
		const {ensureVaultDb, getVaultDb, migrateHttpCaseMethodUrl} = await import(
			"../src/utils/vaultDb.js"
		);
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "login",
			method: "GET",
			url: "http://127.0.0.1/req"
		});
		const cse = s.getRequestCase(s.listRequestSummaries(col.id)[0].cases[0].id);
		getVaultDb()
			.prepare(`UPDATE http_request_case SET method = ?, url = ? WHERE id = ?`)
			.run("POST", "http://127.0.0.1/stale", cse.id);
		migrateHttpCaseMethodUrl(getVaultDb());
		const aligned = s.getRequestCase(cse.id);
		assert.equal(aligned.method, "GET");
		assert.equal(aligned.url, "http://127.0.0.1/req");
	});

	it("persists path and formItems on request and case", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("oa");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "upload",
			method: "POST",
			url: "{{baseUrl}}/oa/{id}",
			path: [{key: "id", value: "1", enabled: true}],
			formItems: [{id: "f1", key: "file", value: "", enabled: true, kind: "file"}]
		});
		assert.equal(s.getRequest(req.id).path[0]?.key, "id");
		assert.equal(s.getRequest(req.id).formItems[0]?.kind, "file");
		const cse = s.createRequestCase({requestId: req.id, name: "c1"});
		s.updateRequestCase(cse.id, {
			path: [{key: "id", value: "2", enabled: true}],
			formItems: [{id: "f2", key: "file", value: "", enabled: true, kind: "file"}]
		});
		assert.equal(s.getRequestCase(cse.id).path[0]?.value, "2");
		assert.equal(s.getRequestCase(cse.id).formItems[0]?.key, "file");
	});
});
