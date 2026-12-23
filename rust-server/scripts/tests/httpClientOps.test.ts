import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import {createCollection, createEnvironment, listCollectionVars, listEnvVars} from "../core/utils/httpClientStore.js";
import {runOps, type OpsRuntime} from "../core/utils/httpClientOps.js";

useMemoryStore();

function runtime(options: Partial<OpsRuntime> = {}): OpsRuntime {
	return {
		vars: {}, url: "https://example.invalid", method: "GET", headers: {},
		collectionId: createCollection("shop").id,
		environmentId: createEnvironment("dev").id,
		envKeys: new Set(), collectionKeys: new Set(), tempKeys: new Set(),
		logs: [], tests: [],
		...options
	};
}

describe("HTTP variable operations", () => {
	it("persists environment and collection writes without overwriting a temporary value", async () => {
		const state = runtime();
		await runOps([
			{type: "setVar", scope: "temp", key: "token", value: "local"},
			{type: "setVar", scope: "collection", key: "token", value: "collection"},
			{type: "setVar", scope: "env", key: "token", value: "environment"}
		], state);
		assert.equal(state.vars.token, "local");
		assert.equal(listEnvVars(state.environmentId!)[0].value, "environment");
		assert.equal(listCollectionVars(state.collectionId)[0].value, "collection");
	});

	it("records scoped writes without touching storage when persistVars is false", async () => {
		const state = runtime({persistVars: false});
		await runOps([
			{type: "setVar", scope: "env", key: "token", value: "test"},
			{type: "setVar", scope: "collection", key: "auth", value: "Bearer {{token}}"}
		], state);
		assert.deepEqual(state.envWrites, {token: "test"});
		assert.deepEqual(state.collectionWrites, {auth: "Bearer test"});
		assert.deepEqual(state.vars, {token: "test", auth: "Bearer test"});
		assert.deepEqual(listEnvVars(state.environmentId!), []);
		assert.deepEqual(listCollectionVars(state.collectionId), []);
	});

	it("rejects temporary writes in global setup", async () => {
		const state = runtime({allowTempSet: false});
		await assert.rejects(runOps([{type: "setVar", scope: "temp", key: "x", value: "1"}], state),
			/全场一次不能设置临时变量/);
	});

	it("rejects collection writes for a manual step", async () => {
		const state = runtime({allowCollectionSet: false, collectionId: ""});
		await assert.rejects(runOps([{type: "setVar", scope: "collection", key: "x", value: "1"}], state),
			/手填步骤不能设置集合变量/);
	});

	it("skips the rest of pre-operations when configured to skip on failure", async () => {
		const state = runtime({vars: {flag: "stop"}, tempKeys: new Set(["flag"]), preIfThenFail: "skipRest"});
		await runOps([
			{type: "if", source: "var", key: "flag", op: "eq", value: "stop", then: "fail"},
			{type: "print", message: "SHOULD_SKIP"}
		], state);
		assert.ok(state.logs.some(line => /跳过后续/.test(line)));
		assert.ok(!state.logs.some(line => /SHOULD_SKIP/.test(line)));
		assert.deepEqual(state.tests, []);
	});
});
