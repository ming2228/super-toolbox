import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import type {PortableBundle} from "../core/utils/httpClientPortable.js";
import {getVaultDb} from "../core/utils/vaultDb.js";
import * as s from "../core/utils/httpClientStore.js";
import * as lt from "../core/utils/httpClientLoadtestStore.js";
import * as svc from "../core/utils/vaultService.js";

useMemoryStore();

describe("custom Authorization", () => {
	it("encrypts directly entered tokens for requests, cases and loadtest steps", () => {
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

	it("keeps directly entered tokens usable after Vault key rotation and clears them on reset", () => {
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

	for (const format of ["Native", "Postman"] as const) {
		it(`preserves custom auth through ${format} export and import`, async () => {
			const codec = format === "Native"
				? await import("../core/utils/httpClientCodecNative.js")
				: await import("../core/utils/httpClientCodecPostman.js");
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
