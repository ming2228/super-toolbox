import {afterEach, beforeEach, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {exportHttpBackup, hasHttpData, httpBackupSummary, restoreHttpBackup} from "../../src/utils/httpClientBackup.js";
import {closeVaultDb, getVaultDb, setUserKeyEnabled} from "../../src/utils/vaultDb.js";
import {clearVaultSession, setVaultSession} from "../../src/utils/vaultSession.js";
import * as http from "../../src/utils/httpClientStore.js";
import {createLoadtest, insertReport} from "../../src/utils/httpClientLoadtestStore.js";
import {saveLoopConfig, getLoopConfig} from "../../src/utils/httpClientLoopStore.js";
import {storedAuthJson} from "../../src/utils/httpClientAuth.js";

let tmp: string;
const previous = process.env.SQLITE_DIR;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-backup-"));
	process.env.SQLITE_DIR = tmp;
	setUserKeyEnabled(true);
	setVaultSession("test-source", 60000);
});
afterEach(() => {
	closeVaultDb();
	clearVaultSession();
	if (previous === undefined) delete process.env.SQLITE_DIR;
	else process.env.SQLITE_DIR = previous;
	fs.rmSync(tmp, {recursive: true, force: true});
});

it("round-trips all HTTP tables with a different vault key and keeps Mock disabled", () => {
	const db = getVaultDb();
	const {id: collectionId} = http.createCollection("API");
	http.setCollectionSwaggerBasicAuth(collectionId, "user", "swagger-password");
	const folder = http.createFolder({collectionId, name: "folder", parentId: null});
	const request = http.createRequest({
		collectionId, folderId: folder.id, name: "ping", method: "GET", url: "https://example.invalid",
		authMode: "bearer", auth: {token: "request-token"},
	});
	const {id: environmentId} = http.createEnvironment("test");
	http.setActiveEnvironment(environmentId);
	http.putCollectionVar({collectionId, key: "secret", value: "collection-secret"});
	http.replaceEnvVarMatrix([{key: "key", defaultValue: "default-secret", values: {[environmentId]: "env-secret"}}]);
	db.prepare("INSERT INTO http_cookie VALUES ('c', ?, 'name', 'cookie', 'example.invalid', '/', NULL)").run(environmentId);
	saveLoopConfig({
		requestId: request.id, caseId: null, environmentId, variables: [], indexRules: [],
		execution: {mode: "count", count: 2, stopCondition: {source: "var", key: "", op: "eq", value: ""}, intervalMs: 0, onError: "stop"},
		requestParams: {path: [], query: [], headers: [], bodyMode: "none", bodyText: "", formItems: [], authMode: "bearer", auth: {token: "loop-token"}},
	});
	const actualRequest = {method: request.method, url: request.url, headers: {}, body: ""};
	http.appendSendLog({
		method: request.method, url: request.url, status: 200, durationMs: 2,
		snapshot: {...actualRequest, collectionId, bodyMode: "none"},
		source: {requestId: request.id, caseId: null, response: {
			status: 200, durationMs: 2, headers: {}, body: "response-secret", truncated: false,
			tests: [], logs: [], actualRequest, preRequests: [], postRequests: [],
		}},
	});
	const loadtest = createLoadtest();
	db.prepare("INSERT INTO http_loadtest_step (id, loadtest_id, sort_order, kind, auth_json) VALUES ('s', ?, 1, 'manual', ?)")
		.run(loadtest.id, storedAuthJson({token: "step-token"}));
	insertReport({loadtestId: loadtest.id, status: "finished", environmentName: null, configSnapshot: loadtest, summary: {}, series: [], samples: []});
	db.prepare("UPDATE http_collection SET mock_enabled = 1").run();
	const backup = exportHttpBackup()!;
	assert.match(httpBackupSummary(backup), /1 个请求/);
	assert.equal(Object.keys(backup.tables).length, 15);
	for (const [name, rows] of Object.entries(backup.tables)) {
		assert.equal(rows.length, 1, name);
		assert.equal(Object.keys(rows[0]).length, db.prepare(`PRAGMA table_info(${name})`).all().length - ("key" in rows[0] ? 1 : 0), name);
	}
	const wire = JSON.stringify(backup);
	assert.doesNotMatch(wire, /tokenEnc|_enc"/);
	for (const secret of ["swagger-password", "request-token", "step-token", "loop-token", "response-secret", "collection-secret", "env-secret", "default-secret"]) {
		assert.ok(wire.includes(secret));
	}
	setVaultSession("test-target", 60000);
	db.transaction(() => restoreHttpBackup(JSON.parse(wire)))();
	backup.tables.http_collection[0].mock_enabled = 0;
	assert.deepEqual(exportHttpBackup(), backup);
	assert.equal(getLoopConfig()?.requestParams.auth.token, "loop-token");
	assert.equal(http.getLatestSendResponse(request.id, null)?.body, "response-secret");
	for (const table of ["http_request", "http_request_case", "http_loadtest_step"]) {
		const row = db.prepare(`SELECT auth_json FROM ${table}`).get() as {auth_json: string};
		assert.ok(JSON.parse(row.auth_json).tokenEnc);
	}
	for (const table of ["http_env_var", "http_env_var_default", "http_collection_var"]) {
		assert.ok(db.prepare(`SELECT 1 FROM ${table} WHERE value = '' AND value_enc != ''`).get());
	}
});

it("ignores empty state and rejects malformed or empty replacements without losing local data", () => {
	http.setActiveEnvironment(null);
	assert.equal(hasHttpData(), false);
	assert.equal(exportHttpBackup(), undefined);
	const {id: collectionId} = http.createCollection("keep");
	http.createFolder({collectionId, name: "folder", parentId: null});
	const original = exportHttpBackup()!;
	const restore = getVaultDb().transaction(restoreHttpBackup);
	for (const change of [
		(data: typeof original.tables) => {for (const rows of Object.values(data)) rows.length = 0;},
		(data: typeof original.tables) => {data.http_folder[0].parent_id = data.http_folder[0].id;},
		(data: typeof original.tables) => {data.http_collection[0].headers_json = "{";},
		(data: typeof original.tables) => {Object.assign(data, {cipher_store: []});},
		(data: typeof original.tables) => {Object.assign(data.http_collection[0], {unknown: "x"});},
	]) {
		const backup = structuredClone(original);
		change(backup.tables);
		assert.throws(() => httpBackupSummary(backup), {statusCode: 400});
		assert.throws(() => restore(backup), {statusCode: 400});
	}
	const duplicateName = structuredClone(original);
	duplicateName.tables.http_collection.push({...original.tables.http_collection[0], id: "another"});
	assert.throws(() => httpBackupSummary(duplicateName), {statusCode: 400});
	assert.throws(() => restore(duplicateName), {statusCode: 400});
	const replacement = structuredClone(original);
	replacement.tables.http_collection[0].name = "replacement";
	getVaultDb().exec("CREATE TRIGGER fail BEFORE INSERT ON http_folder BEGIN SELECT RAISE(ABORT, 'test failure'); END");
	assert.throws(() => restore(replacement), /test failure/);
	assert.deepEqual(exportHttpBackup(), original);
});

it("preserves legacy report JSON and plaintext variables, encrypting variables on restore", () => {
	const db = getVaultDb();
	const loadtest = createLoadtest();
	insertReport({loadtestId: loadtest.id, status: "finished", environmentName: null,
		configSnapshot: null, summary: {}, series: {values: []}, samples: null});
	db.prepare("INSERT INTO http_env_var_default VALUES ('v', 'var', 'legacy', '', 1)").run();
	const backup = exportHttpBackup()!;
	db.transaction(restoreHttpBackup)(backup);
	assert.deepEqual(exportHttpBackup(), backup);
	assert.ok(db.prepare("SELECT 1 FROM http_env_var_default WHERE value = '' AND value_enc != ''").get());
});

it("exports a legacy database read-only when newer history columns and loop tables are absent", async () => {
	const {openLegacyBackupSource, VAULT_DB_FILENAME} = await import("../../src/utils/vaultDb.js");
	http.createCollection("legacy");
	getVaultDb().exec(`
		DROP TABLE http_loop_config;
		ALTER TABLE http_send_log DROP COLUMN response_enc;
		ALTER TABLE http_send_log DROP COLUMN case_id;
		ALTER TABLE http_send_log DROP COLUMN request_id;
		INSERT INTO http_send_log (id, method, url, created_at, snapshot_json)
			VALUES ('log', 'GET', 'https://example.invalid', 1, 'null');
	`);
	closeVaultDb();
	const file = path.join(tmp, VAULT_DB_FILENAME);
	const before = fs.readFileSync(file);
	openLegacyBackupSource(file);
	const backup = exportHttpBackup()!;
	assert.equal(backup.tables.http_collection[0].name, "legacy");
	assert.equal(backup.tables.http_send_log[0].response, null);
	assert.deepEqual(backup.tables.http_loop_config, []);
	assert.equal(getVaultDb().readonly, true);
	closeVaultDb();
	assert.deepEqual(fs.readFileSync(file), before);
});
