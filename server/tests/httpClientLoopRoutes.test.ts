import {afterEach, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type {LoopConfig} from "../../shared/httpClientLoop.js";

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-loop-routes-")); process.env.SQLITE_DIR = tmp; });
afterEach(async () => {
	const {stopAllLoops} = await import("../src/utils/httpClientLoopEngine.js");
	await stopAllLoops();
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb(); delete process.env.SQLITE_DIR; fs.rmSync(tmp, {recursive: true, force: true});
});
async function setup() {
	const {httpClientRoutes} = await import("../src/routes/httpClient.js");
	const s = await import("../src/utils/httpClientStore.js");
	const collection = s.createCollection("loop route");
	const request = s.createRequest({collectionId: collection.id, name: "route", method: "GET", url: "http://127.0.0.1:1"});
	const cfg: LoopConfig = {requestId: request.id, caseId: null, environmentId: null,
		variables: [{name: "items", valueType: "json", value: "[]"}], indexRules: [{name: "i", arrayPath: "items", mode: "increment"}],
		execution: {mode: "condition", count: 1, stopCondition: {source: "var", key: "i", op: "gte", value: "{{items.length}}"}, intervalMs: 0, onError: "stop"},
		requestParams: {path: [], query: [], headers: [], bodyMode: "none", bodyText: "", formItems: [], authMode: "none", auth: {}}};
	const app = Fastify();
	await app.register(httpClientRoutes, {prefix: "/httpClient"});
	return {app, cfg};
}
describe("HTTP loop routes", () => {
	it("keeps the original client's network access for background iterations", async () => {
		const {app, cfg} = await setup();
		try {
			cfg.execution.mode = "count";
			const started = (await app.inject({
				method: "POST", url: "/httpClient/loop/start", remoteAddress: "198.51.100.7",
				payload: {config: cfg}
			})).json();
			assert.equal(started.code, 200);
			const id = started.result.id;
			await new Promise<void>(resolve => setImmediate(resolve));
			const result = (await app.inject({url: `/httpClient/loop/runs/${id}/results/1`})).json();
			assert.match(result.result.error, /无法通过服务端访问回环地址/);
		} finally { await app.close(); }
	});

	it("serves result pages separately from lightweight run status and validates pagination", async () => {
		const {app, cfg} = await setup();
		try {
			cfg.execution.mode = "count";
			cfg.execution.count = 41;
			cfg.execution.onError = "continue";
			const started = (await app.inject({method: "POST", url: "/httpClient/loop/start", payload: {config: cfg}})).json();
			assert.equal(started.code, 200);
			const id = started.result.id;
			let state;
			for (let i = 0; i < 500; i++) {
				state = (await app.inject({url: `/httpClient/loop/runs/${id}`})).json().result;
				if (state.state !== "running") break;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			assert.equal(state.completed, 41);
			assert.equal(state.resultCount, 41);
			assert.deepEqual(state.rows, []);
			const first = (await app.inject({url: `/httpClient/loop/runs/${id}/results`})).json();
			assert.equal(first.code, 200);
			assert.equal(first.result.page, 1);
			assert.equal(first.result.pageSize, 20);
			assert.equal(first.result.total, 41);
			assert.equal(first.result.rows[0].iteration, 1);
			const last = (await app.inject({url: `/httpClient/loop/runs/${id}/results?page=3&pageSize=20`})).json();
			assert.deepEqual(last.result.rows.map((row: {iteration: number}) => row.iteration), [41]);
			for (const query of ["page=0", "pageSize=0", "pageSize=1.5", "page=bad"]) {
				assert.equal((await app.inject({url: `/httpClient/loop/runs/${id}/results?${query}`})).json().code, 400);
			}
			const current = (await app.inject({url: `/httpClient/loop/current?requestId=${cfg.requestId}&caseId=`})).json().result;
			assert.deepEqual(current.rows, []);
			const stop = (await app.inject({method: "POST", url: `/httpClient/loop/runs/${id}/stop`})).json().result;
			assert.deepEqual(stop.rows, []);
		} finally { await app.close(); }
	});
	it("persists one configuration and exposes a zero-request conditional run", async () => {
		const {app, cfg} = await setup();
		try {
			const empty = (await app.inject({url: "/httpClient/loop/config"})).json();
			assert.equal(empty.code, 200); assert.equal(empty.result, null);
			const saved = (await app.inject({method: "PUT", url: "/httpClient/loop/config", payload: cfg})).json();
			assert.equal(saved.code, 200); assert.equal(saved.result.requestId, cfg.requestId);
			const started = (await app.inject({method: "POST", url: "/httpClient/loop/start", payload: {config: cfg}})).json();
			assert.equal(started.code, 200);
			await new Promise((resolve) => setImmediate(resolve));
			const run = (await app.inject({url: `/httpClient/loop/runs/${started.result.id}`})).json().result;
			assert.equal(run.state, "finished"); assert.equal(run.completed, 0); assert.equal(run.stopReason, "condition");
			const page = (await app.inject({url: `/httpClient/loop/runs/${started.result.id}/results`})).json().result;
			assert.equal(page.total, 0); assert.deepEqual(page.rows, []);
			const current = (await app.inject({url: `/httpClient/loop/current?requestId=${cfg.requestId}&caseId=`})).json();
			assert.equal(current.result.id, started.result.id);
		} finally { await app.close(); }
	});
	it("rejects processor overrides and invalid sources without starting or overwriting a configuration", async () => {
		const {app, cfg} = await setup();
		try {
			await app.inject({method: "PUT", url: "/httpClient/loop/config", payload: cfg});
			for (const invalid of [{...cfg, preOps: []}, {...cfg, requestId: "missing"}, {...cfg, requestParams: {...cfg.requestParams, assertions: []}}]) {
				const res = (await app.inject({method: "POST", url: "/httpClient/loop/start", payload: {config: invalid}})).json();
				assert.notEqual(res.code, 200);
			}
			const saved = (await app.inject({url: "/httpClient/loop/config"})).json();
			assert.equal(saved.result.requestId, cfg.requestId);
			assert.equal((await app.inject({url: "/httpClient/loop/current"})).json().result, null);
		} finally { await app.close(); }
	});
});
