import {afterEach, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type {AddressInfo} from "node:net";
import {applyAuth, sendHttp, sendSnapshot} from "../src/utils/httpClientSend.js";
import type {PortableBundle} from "../src/utils/httpClientPortable.js";

let tmp: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-custom-auth-"));
	process.env.SQLITE_DIR = tmp;
});
afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	const {clearVaultSession, resetUnlockFailures} = await import("../src/utils/vaultSession.js");
	clearVaultSession();
	resetUnlockFailures();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("custom Authorization", () => {
	it("encrypts directly entered tokens for requests, cases and loadtest steps", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const lt = await import("../src/utils/httpClientLoadtestStore.js");
		ensureVaultDb();
		const col = s.createCollection("custom-auth");
		const auth = {scheme: "MenuIntegration", token: "must-never-be-stored-raw"};
		const req = s.createRequest({collectionId: col.id, name: "grant", method: "POST", url: "https://example.test/grants", authMode: "custom", auth});
		assert.deepEqual(s.getRequest(req.id).auth, auth);
		const cse = s.createRequestCase({requestId: req.id, name: "case"});
		assert.deepEqual(s.getRequestCase(cse.id).auth, auth);
		assert.deepEqual(s.updateRequest(req.id, {name: "renamed"}).auth, auth);
		assert.deepEqual(s.updateRequestCase(cse.id, {name: "renamed case"}).auth, auth);
		const updatedAuth = {...auth, token: "replacement-only-key"};
		assert.deepEqual(s.updateRequest(req.id, {auth: updatedAuth}).auth, updatedAuth);
		assert.deepEqual(s.updateRequestCase(cse.id, {auth: updatedAuth}).auth, updatedAuth);
		// A token entered before its scheme must stay protected when switching modes.
		const unfinished = s.createRequest({collectionId: col.id, name: "unfinished", method: "GET", authMode: "custom", auth: {token: auth.token}});
		assert.equal(s.updateRequest(unfinished.id, {authMode: "none", auth: {token: auth.token}}).auth.token, auth.token);
		const loadtest = lt.createLoadtest();
		const saved = lt.updateLoadtest(loadtest.id, {steps: [{kind: "manual", sortOrder: 0, authMode: "custom", auth}]});
		assert.deepEqual(saved.steps[0]!.auth, auth);
		const report = lt.insertReport({loadtestId: loadtest.id, status: "finished", environmentName: null,
			configSnapshot: saved, summary: {}, series: [], samples: []});
		assert.equal(JSON.stringify(report).includes("must-never-be-stored-raw"), false);
		assert.equal((getVaultDb().prepare("SELECT config_snapshot_json FROM http_loadtest_report WHERE id = ?").get(report.id) as {config_snapshot_json: string}).config_snapshot_json.includes("must-never-be-stored-raw"), false);
		const rows = getVaultDb().prepare("SELECT auth_json FROM http_request UNION ALL SELECT auth_json FROM http_request_case UNION ALL SELECT auth_json FROM http_loadtest_step").all();
		assert.equal(JSON.stringify(rows).includes("must-never-be-stored-raw"), false);
		assert.equal(JSON.stringify(rows).includes("replacement-only-key"), false);
	});

	it("keeps directly entered tokens usable after Vault key rotation and clears them on reset", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const lt = await import("../src/utils/httpClientLoadtestStore.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		const col = s.createCollection("custom-auth");
		const auth = {scheme: "MenuIntegration", token: "rotation-fixture-key"};
		const req = s.createRequest({collectionId: col.id, name: "grant", method: "POST", url: "https://example.test/grants", authMode: "custom", auth});
		const cse = s.createRequestCase({requestId: req.id, name: "case"});
		const loadtest = lt.createLoadtest();
		lt.updateLoadtest(loadtest.id, {steps: [{kind: "manual", sortOrder: 0, authMode: "custom", auth}]});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.deepEqual(s.getRequest(req.id).auth, auth);
		assert.deepEqual(s.getRequestCase(cse.id).auth, auth);
		assert.deepEqual(lt.getLoadtest(loadtest.id).steps[0]!.auth, auth);
		svc.resetToDefaultKey({oldKey: "secret2"});
		assert.equal(s.getRequest(req.id).auth.token ?? "", "");
		assert.equal(s.getRequestCase(cse.id).auth.token ?? "", "");
		assert.equal(lt.getLoadtest(loadtest.id).steps[0]!.auth.token ?? "", "");
	});

	it("uses the specified scheme and interpolated token, overriding existing Authorization", () => {
		const headers = new Headers({Authorization: "old"});
		applyAuth(headers, "custom", {scheme: "MenuIntegration", token: "{{MENU_INTEGRATION_KEY}}"}, {
			MENU_INTEGRATION_KEY: "fixture-only-key"
		});
		assert.equal(headers.get("authorization"), "MenuIntegration fixture-only-key");
	});

	it("rejects invalid schemes and empty credentials without exposing tokens", () => {
		for (const auth of [
			{scheme: "", token: "fixture-only-key"},
			{scheme: "Bad Scheme", token: "fixture-only-key"},
			{scheme: "MenuIntegration\nX-Test:", token: "fixture-only-key"},
			{scheme: "MenuIntegration", token: ""},
			{scheme: "MenuIntegration", token: "fixture-only-key\ninvalid"}
		]) {
			assert.throws(() => applyAuth(new Headers(), "custom", auth, {}), (err: Error & {statusCode?: number}) => {
				assert.equal(err.statusCode, 400);
				assert.equal(err.message.includes("fixture-only-key"), false);
				return true;
			});
		}
	});

	it("saves and sends custom auth using an encrypted variable and keeps credentials out of request records", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("custom-auth");
		s.putCollectionVar({collectionId: col.id, key: "MENU_INTEGRATION_KEY", value: "fixture-only-key", isSecret: true});
		const storedVar = getVaultDb().prepare("SELECT value, value_enc FROM http_collection_var WHERE key = ?").get("MENU_INTEGRATION_KEY") as {value: string; value_enc: string};
		assert.equal(storedVar.value, "");
		assert.equal(storedVar.value_enc.includes("fixture-only-key"), false);
		const received: string[] = [];
		const server = http.createServer((req, res) => {
			received.push(req.headers.authorization ?? "");
			res.end("ok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/installation-grants`;
			const req = s.createRequest({collectionId: col.id, name: "grant", method: "POST", url,
				authMode: "custom", auth: {scheme: "MenuIntegration", token: "{{MENU_INTEGRATION_KEY}}"}});
			assert.equal(s.getRequest(req.id).auth.scheme, "MenuIntegration");
			const result = await sendHttp({...s.getRequest(req.id), environmentId: null});
			assert.deepEqual(received, ["MenuIntegration fixture-only-key"]);
			assert.equal(result.actualRequest.headers.authorization, "MenuIntegration [REDACTED]");
			const log = s.listSendLogs()[0]!;
			assert.equal(JSON.stringify(log).includes("fixture-only-key"), false);
			await sendSnapshot(log.snapshot!, null);
			assert.deepEqual(received, ["MenuIntegration fixture-only-key", "MenuIntegration fixture-only-key"]);
			assert.equal(JSON.stringify(s.listSendLogs()).includes("fixture-only-key"), false);
			const inline = await sendHttp({...s.getRequest(req.id), environmentId: null,
				auth: {scheme: "MenuIntegration", token: "fixture-only-key"}});
			assert.equal(inline.actualRequest.headers.authorization, "MenuIntegration [REDACTED]");
			assert.equal(JSON.stringify(s.listSendLogs()).includes("fixture-only-key"), false);
			await assert.rejects(() => sendSnapshot(s.listSendLogs()[0]!.snapshot!, null),
				(err: Error & {statusCode?: number}) => err.statusCode === 400 && /脱敏/.test(err.message));
		} finally {
			await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
		}
	});

	for (const format of ["Native", "Postman"] as const) {
		it(`preserves custom auth through ${format} export and import`, async () => {
			const codec = format === "Native"
				? await import("../src/utils/httpClientCodecNative.js")
				: await import("../src/utils/httpClientCodecPostman.js");
			const encode = "nativeEncode" in codec ? codec.nativeEncode : codec.postmanEncode;
			const decode = "nativeDecode" in codec ? codec.nativeDecode : codec.postmanDecode;
			const bundle: PortableBundle = {collections: [{name: "c", headers: [], variables: [], folders: [], requests: [{
				name: "grant", method: "POST", url: "https://example.test/grants", query: [], headers: [], bodyMode: "none", bodyText: "",
				authMode: "custom", auth: {scheme: "MenuIntegration", token: "{{MENU_INTEGRATION_KEY}}"}, description: ""
			}]}], environments: []};
			const files = encode(bundle);
			const decoded = decode(files.map((f) => ({filename: f.name, text: f.text})));
			const req = decoded.collections[0]!.requests[0]!;
			assert.equal(req.authMode, "custom");
			assert.deepEqual(req.auth, {scheme: "MenuIntegration", token: "{{MENU_INTEGRATION_KEY}}"});
		});
	}
});
