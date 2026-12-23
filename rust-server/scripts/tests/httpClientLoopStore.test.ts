import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import type {LoopConfig} from "../../../shared/httpClientLoop.js";
import * as http from "../core/utils/httpClientStore.js";
import * as store from "../core/utils/httpClientLoopStore.js";
import * as db from "../core/utils/vaultDb.js";
import {vaultDecrypt} from "../storage/native.js";
import * as vault from "../core/utils/vaultService.js";
import {clearVaultSession} from "../core/utils/vaultSession.js";

useMemoryStore();

let fixtureNumber = 0;
function fixture(): LoopConfig {
	const collection = http.createCollection(`loop-${++fixtureNumber}`);
	const request = http.createRequest({collectionId: collection.id, folderId: null, name: "ping", method: "GET", url: "http://localhost/ping"});
	return {
		requestId: request.id, caseId: null, environmentId: null,
		variables: [{name: "secret", valueType: "text", value: "loop-secret"}, {name: "users", valueType: "json", value: '[{"id":1}]'}],
		indexRules: [{name: "i", arrayPath: "users", mode: "random"}],
		execution: {mode: "count", count: 2, stopCondition: {source: "var", key: "", op: "eq", value: ""}, intervalMs: 0, onError: "stop"},
		requestParams: {path: [], query: [{key: "id", value: "{{users[i].id}}", enabled: true}], headers: [], bodyMode: "none", bodyText: "", formItems: [{id: "f", key: "upload", value: "example.png", kind: "file"}], authMode: "bearer", auth: {token: "secret-token"}}
	};
}

describe("httpClientLoopStore", () => {
	it("overwrites a single encrypted row and survives storage adapter reinitialization", () => {
		assert.equal(store.getLoopConfig(), null);
		const first = fixture();
		store.saveLoopConfig(first);
		const last = fixture();
		const saved = store.saveLoopConfig(last);
		assert.deepEqual(saved, {...last, updateAt: saved.updateAt});
		assert.ok(saved.updateAt > 0);
		const rows = db.getVaultDb().prepare("SELECT * FROM http_loop_config").all() as {id: number; config_enc: string; request_id: string; config_version: number}[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0].id, 1);
		assert.equal(rows[0].request_id, last.requestId);
		assert.equal(rows[0].config_version, 1);
		assert.ok(!rows[0].config_enc.includes("loop-secret"));
		assert.deepEqual(JSON.parse(vaultDecrypt(rows[0].config_enc, vault.resolveActiveKeyMaterial())), last);
		assert.throws(() => db.getVaultDb().prepare("INSERT INTO http_loop_config SELECT 2, request_id, case_id, config_version, config_enc, update_at FROM http_loop_config").run(), /CHECK/);
		db.closeVaultDb();
		assert.deepEqual(store.getLoopConfig(), saved);
	});

	it("rejects malformed values and handler overrides while retaining the last valid save", () => {
		const config = fixture();
		const saved = store.saveLoopConfig(config);
		const invalid: unknown[] = [null, [], {...config, requestId: ""}, {...config, preOps: []}, {...config, assertions: []},
			{...config, requestParams: {...config.requestParams, postOps: []}},
			{...config, requestParams: {...config.requestParams, preScript: "evil()"}},
			{...config, requestParams: {...config.requestParams, auth: {token: 1}}},
			{...config, requestParams: {...config.requestParams, query: [{key: "x", value: "v", enabled: "false"}]}},
			{...config, requestParams: {...config.requestParams, formItems: [{id: "x", key: "f", value: "x", kind: "file", filePath: "/tmp/secret"}]}},
			{...config, variables: [{name: "x", valueType: "json", value: "{"}]},
			{...config, variables: [{name: "x", valueType: "text", value: "a"}, {name: "x", valueType: "text", value: "b"}]},
			{...config, indexRules: [{name: "secret", arrayPath: "users", mode: "random"}]},
			{...config, indexRules: [{name: "i", arrayPath: "", mode: "increment"}]},
			...[0, -1, 1.2, NaN, Infinity].map(count => ({...config, execution: {...config.execution, count}})),
			...[ -1, NaN, Infinity].map(intervalMs => ({...config, execution: {...config.execution, intervalMs}})),
			{...config, execution: {...config.execution, mode: "condition"}},
			{...config, execution: {...config.execution, stopCondition: {source: "response", key: "x", op: "eq"}}},
			{...config, execution: {...config.execution, stopCondition: {source: "var", key: "x", op: "eval", value: "evil()"}}},
			{...config, execution: {...config.execution, stopCondition: {join: "and", items: [], script: "evil()"}}}
		];
		for (const value of invalid) {
			assert.throws(() => store.saveLoopConfig(value as LoopConfig), (error: {statusCode?: number}) => error.statusCode === 400, JSON.stringify(value));
			assert.deepEqual(store.getLoopConfig(), saved);
		}
	});

	it("validates request, case ownership and environment but loads stale references for the UI", () => {
		const config = fixture();
		const other = fixture();
		const requestCase = http.createRequestCase({requestId: config.requestId, name: "case"});
		const environment = http.createEnvironment("dev");
		config.caseId = requestCase.id;
		config.environmentId = environment.id;
		const saved = store.saveLoopConfig(config);
		for (const invalid of [{...config, requestId: "missing"}, {...config, requestId: other.requestId}, {...config, caseId: "missing"}, {...config, environmentId: "missing"}]) {
			assert.throws(() => store.validateLoopConfig(invalid), (error: {statusCode?: number}) => error.statusCode === 400);
		}
		http.deleteRequest(config.requestId);
		assert.deepEqual(store.getLoopConfig(), saved);
		assert.throws(() => store.saveLoopConfig(config));
	});

	it("accepts recursive variable conditions and runtime array sources without random warnings", () => {
		const config = fixture();
		config.indexRules[0].arrayPath = "environmentData.users";
		config.execution.mode = "condition";
		config.execution.stopCondition = {join: "or", items: [{source: "var", key: "i", op: "gte", value: "10"}, {join: "and", items: [{source: "var", key: "secret", op: "exists"}]}]};
		assert.deepEqual(store.validateLoopConfig(config), config);
	});

	it("rejects malformed JSON bodies without replacing the saved config and preserves unquoted templates", () => {
		const config = fixture();
		config.requestParams.bodyMode = "json";
		config.requestParams.bodyText = '{"id": {{users[i].id}}, "label": "{{secret}}"}';
		const saved = store.saveLoopConfig(config);
		assert.equal(saved.requestParams.bodyText, '{"id": {{users[i].id}}, "label": "{{secret}}"}');
		config.requestParams.bodyText = '{"id": {{users[i].id}},}';
		assert.throws(() => store.saveLoopConfig(config), (error: {statusCode?: number}) => error.statusCode === 400);
		assert.deepEqual(store.getLoopConfig(), saved);
	});

	it("reencrypts on user key setup and modification, requires unlocking, and clears on reset", () => {
		const config = fixture();
		const saved = store.saveLoopConfig(config);
		vault.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.deepEqual(store.getLoopConfig(), saved);
		vault.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.deepEqual(store.getLoopConfig(), saved);
		clearVaultSession();
		for (const operation of [() => store.getLoopConfig(), () => store.saveLoopConfig(config)]) {
			assert.throws(operation, (error: {statusCode?: number; vaultLocked?: boolean}) => error.statusCode === 403 && error.vaultLocked === true);
		}
		vault.unlockUserKey({key: "secret2", idleTimeout: 30, idleUnit: "minutes"});
		vault.resetToDefaultKey({oldKey: "secret2"});
		assert.equal(store.getLoopConfig(), null);
	});

	it("returns null without unlocking an empty store and wipes config after failed unlocks", () => {
		const config = fixture();
		vault.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		assert.equal(store.getLoopConfig(), null);
		vault.unlockUserKey({key: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		store.saveLoopConfig(config);
		clearVaultSession();
		for (let i = 0; i < 3; i++) assert.throws(() => vault.unlockUserKey({key: "wrong", idleTimeout: 30, idleUnit: "minutes"}));
		vault.wipeResetAfterFailures();
		assert.equal(store.getLoopConfig(), null);
	});
});
