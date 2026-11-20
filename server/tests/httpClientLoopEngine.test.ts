import {afterEach, beforeEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type {AddressInfo} from "node:net";
import type {LoopConfig, LoopRunSnapshot} from "../../shared/httpClientLoop.js";

let tmp: string;
const servers: http.Server[] = [];
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-loop-engine-"));
	process.env.SQLITE_DIR = tmp;
});
afterEach(async () => {
	const engine = await import("../src/utils/httpClientLoopEngine.js").catch(() => null);
	await engine?.stopAllLoops();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {clearVaultSession} = await import("../src/utils/vaultSession.js");
	closeVaultDb();
	clearVaultSession();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function listen(handler: http.RequestListener) {
	const server = http.createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function configFor(url: string): Promise<LoopConfig> {
	const s = await import("../src/utils/httpClientStore.js");
	const collection = s.createCollection("loop");
	const request = s.createRequest({collectionId: collection.id, name: "loop", method: "POST", url});
	return {
		requestId: request.id, caseId: null, environmentId: null,
		variables: [], indexRules: [],
		execution: {mode: "count", count: 3, stopCondition: {source: "var", key: "", op: "eq", value: ""}, intervalMs: 0, onError: "stop"},
		requestParams: {path: [], query: [], headers: [], bodyMode: "none", bodyText: "", formItems: [], authMode: "none", auth: {}}
	};
}

async function finished(id: string): Promise<LoopRunSnapshot> {
	const {getLoopRun} = await import("../src/utils/httpClientLoopEngine.js");
	const until = Date.now() + 5000;
	while (Date.now() < until) {
		const run = getLoopRun(id);
		if (run.state !== "running" && run.state !== "stopping") return run;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("loop did not finish within 5s");
}

describe("HTTP loop engine", () => {
	it("retains every iteration beyond 100 and pages all 141 results without losing first-round detail", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((req, res) => {
			calls++;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({index: new URL(req.url!, "http://x").searchParams.get("i")}));
		}));
		cfg.variables = [{name: "items", valueType: "json", value: JSON.stringify(Array.from({length: 141}, (_, i) => i))}];
		cfg.indexRules = [{name: "i", arrayPath: "items", mode: "increment"}];
		cfg.execution.mode = "condition";
		cfg.execution.stopCondition = {source: "var", key: "i", op: "gte", value: "{{items.length}}"};
		cfg.requestParams.query = [{key: "i", value: "{{i}}"}];
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(calls, 141);
		assert.equal(run.completed, 141);
		assert.equal(run.rows.length, 141);
		assert.equal(run.rows[0].variables.i, 0);
		assert.equal(run.rows[140].variables.i, 140);
		assert.equal(JSON.parse(e.getLoopResult(run.id, 1).response!.body).index, "0");
		assert.equal(JSON.parse(e.getLoopResult(run.id, 141).response!.body).index, "140");
		const first = e.getLoopResults(run.id, 1, 20);
		assert.equal(first.runId, run.id);
		assert.equal(first.total, 141);
		assert.equal(first.rows.length, 20);
		assert.equal(first.rows[0].iteration, 1);
		assert.equal(first.rows[19].iteration, 20);
		assert.equal("response" in first.rows[0], false);
		const last = e.getLoopResults(run.id, 8, 20);
		assert.deepEqual(last.rows.map((row) => row.iteration), [141]);
		const all = Array.from({length: 8}, (_, i) => e.getLoopResults(run.id, i + 1, 20).rows).flat();
		assert.equal(all.length, 141);
		assert.equal(new Set(all.map((row) => row.iteration)).size, 141);
		assert.deepEqual(all.map((row) => row.iteration), Array.from({length: 141}, (_, i) => i + 1));
		first.rows[0].variables.i = 999;
		assert.equal(e.getLoopResult(run.id, 1).variables.i, 0);
		assert.deepEqual(e.getLoopResults(run.id, 9, 20).rows, []);
		for (const [page, size] of [[0,20], [1,0], [-1,20], [1,1.5], [NaN,20]]) {
			assert.throws(() => e.getLoopResults(run.id, page, size), (err: Error & {statusCode?: number}) => err.statusCode === 400);
		}
		const status = e.getLoopRun(run.id, false);
		assert.equal(status.resultCount, 141);
		assert.deepEqual(status.rows, []);
	});
	it("sends exactly N calls and inherits source processors and assertions without changing source params", async () => {
		const calls: string[] = [];
		const base = await listen((req, res) => { calls.push(req.headers["x-before"] as string); res.writeHead(201); res.end("ok"); });
		const cfg = await configFor(base);
		const s = await import("../src/utils/httpClientStore.js");
		s.updateRequest(cfg.requestId, {preOps: [{type: "setHeader", key: "x-before", value: "inherited"}], assertions: [{type: "status", op: "eq", value: 201}]});
		cfg.requestParams.query = [{key: "extra", value: "loop-only"}];
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.deepEqual(calls, ["inherited", "inherited", "inherited"]);
		assert.equal(run.completed, 3);
		assert.equal(run.stopReason, "count");
		assert.ok(run.rows.every((row) => row.status === 201 && row.assertionStatus === "passed"));
		assert.deepEqual(s.getRequest(cfg.requestId).query, []);
	});
	it("checks dynamic index length before sending the out-of-range iteration and freezes old variables", async () => {
		const received: string[] = [];
		const base = await listen((req, res) => { received.push(new URL(req.url!, "http://x").searchParams.get("id")!); res.end("ok"); });
		const cfg = await configFor(base);
		cfg.variables = [{name: "data", valueType: "json", value: '{"users":[{"id":10},{"id":20},{"id":30}]}'}];
		cfg.indexRules = [{name: "i", arrayPath: "data.users", mode: "increment"}];
		cfg.execution.mode = "condition";
		cfg.execution.stopCondition = {source: "var", key: "i", op: "gte", value: "{{data.users.length}}"};
		cfg.requestParams.query = [{key: "id", value: "{{data.users[i].id}}"}];
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.deepEqual(received, ["10", "20", "30"]);
		assert.equal(run.stopReason, "condition");
		assert.equal(run.rows[0].variables.i, 0);
		assert.equal(run.rows[2].variables.i, 2);
		assert.equal(e.getLoopResult(run.id, 1).variables.i, 0);
	});
	it("finishes an empty incremental array in condition mode without making any request", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((_req, res) => { calls++; res.end(); }));
		cfg.variables = [{name: "items", valueType: "json", value: "[]"}];
		cfg.indexRules = [{name: "i", arrayPath: "items", mode: "increment"}];
		cfg.execution.mode = "condition";
		cfg.execution.stopCondition = {source: "var", key: "i", op: "gte", value: "{{items.length}}"};
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(run.completed, 0);
		assert.equal(run.stopReason, "condition");
		assert.equal(calls, 0);
	});
	it("uses the same random index in query and typed JSON body and keeps JSON types", async () => {
		const received: {index: string; body: unknown}[] = [];
		const cfg = await configFor(await listen(async (req, res) => {
			let body = ""; for await (const chunk of req) body += chunk;
			received.push({index: new URL(req.url!, "http://x").searchParams.get("id")!, body: JSON.parse(body)});
			res.end("ok");
		}));
		cfg.variables = [{name: "items", valueType: "json", value: '[{"id":10,"label":"a\\\"b"},{"id":20,"label":"中"}]'}];
		cfg.indexRules = [{name: "i", arrayPath: "items", mode: "random"}];
		cfg.requestParams.query = [{key: "id", value: "{{items[i].id}}"}];
		cfg.requestParams.bodyMode = "json";
		cfg.requestParams.bodyText = '{"item":{{items[i]}},"index":{{i}}}';
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(run.failed, 0);
		assert.equal(received.length, 3);
		for (const row of received) {
			const body = row.body as {item: {id: number}; index: number};
			assert.equal(row.index, String(body.item.id));
			assert.equal(typeof body.index, "number");
			assert.ok(body.index === 0 || body.index === 1);
		}
	});
	it("carries post-extracted variables to the next stop check without persisting local env overrides", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((_req, res) => { calls++; res.end('{"done":true}'); }));
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("dev");
		s.putEnvVar({environmentId: env.id, key: "done", value: "original"});
		cfg.environmentId = env.id;
		cfg.variables = [{name: "done", valueType: "json", value: "false"}];
		cfg.execution.mode = "condition";
		cfg.execution.stopCondition = {source: "var", key: "done", op: "eq", value: "true"};
		s.updateRequest(cfg.requestId, {postOps: [{type: "extract", source: "body", expr: "jsonpath", path: "$.done", varKey: "done", scope: "temp"}]});
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(run.completed, 1);
		assert.equal(calls, 1);
		assert.equal(s.listEnvVars(env.id).find((row) => row.key === "done")?.value, "original");
	});
	it("manual termination cancels an in-flight request even when the stop condition stays false", async () => {
		let notify!: () => void;
		const requested = new Promise<void>((resolve) => { notify = resolve; });
		const cfg = await configFor(await listen(() => notify()));
		cfg.variables = [{name: "continue", valueType: "text", value: "yes"}];
		cfg.execution.mode = "condition";
		cfg.execution.stopCondition = {source: "var", key: "continue", op: "eq", value: "no"};
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const start = e.startLoop(cfg);
		await requested;
		e.stopLoop(start.id);
		const run = await finished(start.id);
		assert.equal(run.state, "stopped");
		assert.equal(run.stopReason, "manual");
		assert.equal(run.rows[0].state, "stopped");
	});
	it("manual termination cancels an interval without sending the next request", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((_req, res) => { calls++; res.end("ok"); }));
		cfg.execution.intervalMs = 60000;
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const start = e.startLoop(cfg);
		while (e.getLoopRun(start.id).completed < 1) await new Promise((resolve) => setTimeout(resolve, 5));
		e.stopLoop(start.id);
		const run = await finished(start.id);
		assert.equal(run.state, "stopped");
		assert.equal(calls, 1);
	});
	it("allows manual termination after Vault locks without returning protected variable snapshots", async () => {
		let notify!: () => void;
		const requested = new Promise<void>((resolve) => { notify = resolve; });
		const cfg = await configFor(await listen(() => notify()));
		cfg.variables = [{name: "privateValue", valueType: "text", value: "private-loop-value"}];
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const vault = await import("../src/utils/vaultService.js");
		const session = await import("../src/utils/vaultSession.js");
		const run = e.startLoop(cfg);
		await requested;
		vault.setUserKey({key: "loop-test-key", confirmKey: "loop-test-key", idleTimeout: 30, idleUnit: "minutes"});
		session.clearVaultSession();
		assert.throws(() => e.getLoopResults(run.id), (err: Error & {statusCode?: number}) => err.statusCode === 403);
		const stopped = e.stopLoop(run.id);
		assert.equal(JSON.stringify(stopped).includes("private-loop-value"), false);
		assert.deepEqual(stopped.rows, []);
		vault.unlockUserKey({key: "loop-test-key", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal((await finished(run.id)).state, "stopped");
	});
	it("bounds failed response details without retaining an untruncated duplicate partial response", async () => {
		const cfg = await configFor(await listen((_req, res) => { res.end("x".repeat(300 * 1024)); }));
		const s = await import("../src/utils/httpClientStore.js");
		s.updateRequest(cfg.requestId, {postOps: [{type: "script", code: 'throw new Error("循环错误")'}]});
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		const row = e.getLoopResult(run.id, 1);
		assert.equal(row.truncated, true);
		assert.equal(row.partialResponse === undefined, true);
		assert.ok(Buffer.byteLength(JSON.stringify(row)) < 270 * 1024);
	});
	it("preserves structure when copying JSON variables and clears old JSON type after assigning text", async () => {
		const received: string[] = [];
		const cfg = await configFor(await listen((req, res) => { received.push(req.url!); res.end("ok"); }));
		cfg.execution.count = 1;
		cfg.variables = [{name: "data", valueType: "json", value: '{"items":[42]}'}, {name: "label", valueType: "json", value: '"before"'}];
		cfg.requestParams.query = [{key: "id", value: "{{copied.items[0]}}"}, {key: "label", value: "{{label}}"}];
		const s = await import("../src/utils/httpClientStore.js");
		s.updateRequest(cfg.requestId, {preOps: [{type: "setVar", scope: "temp", key: "copied", value: "{{data}}"}, {type: "setVar", scope: "temp", key: "label", value: "after"}]});
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.deepEqual(received, ["/?id=42&label=after"]);
		assert.deepEqual(run.rows[0].variables.copied, {items: [42]});
		assert.equal(run.rows[0].variables.label, "after");
	});
	it("captures the variable values at the failure point when a preprocessor fails before sending", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((_req, res) => { calls++; res.end(); }));
		cfg.variables = [{name: "value", valueType: "text", value: "before"}];
		const s = await import("../src/utils/httpClientStore.js");
		s.updateRequest(cfg.requestId, {preOps: [{type: "setVar", scope: "temp", key: "value", value: "after"}, {type: "setHeader", key: "x-missing", value: "{{missing}}"}]});
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(calls, 0);
		assert.equal(run.rows[0].variables.value, "after");
		assert.equal(run.rows[0].status, null);
	});
	it("stops on postprocessor variable resolution errors even when request failures are configured to continue", async () => {
		let calls = 0;
		const cfg = await configFor(await listen((_req, res) => { calls++; res.end("ok"); }));
		cfg.execution.onError = "continue";
		const s = await import("../src/utils/httpClientStore.js");
		s.updateRequest(cfg.requestId, {postOps: [{type: "setVar", scope: "temp", key: "value", value: "{{missing}}"}]});
		const e = await import("../src/utils/httpClientLoopEngine.js");
		const run = await finished(e.startLoop(cfg).id);
		assert.equal(calls, 1);
		assert.equal(run.state, "error");
		assert.match(run.error!, /missing/);
	});
});
