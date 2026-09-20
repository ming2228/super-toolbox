import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-engine-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
});

afterEach(async () => {
	try {
		const eng = await import("../src/utils/httpClientLoadtestEngine.js");
		eng.requestStop();
		const t0 = Date.now();
		while (eng.isRunning() && Date.now() - t0 < 15000) {
			await new Promise((r) => setTimeout(r, 20));
		}
	} catch {
		/* module missing during RED */
	}
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function listen(
	handler: http.RequestListener
): Promise<{port: number; close: () => Promise<void>}> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const port = (server.address() as AddressInfo).port;
	return {
		port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()));
			})
	};
}

async function waitUntilStopped(
	eng: typeof import("../src/utils/httpClientLoadtestEngine.js"),
	ms = 15000
): Promise<void> {
	const t0 = Date.now();
	while (eng.isRunning()) {
		if (Date.now() - t0 > ms) throw new Error("timeout waiting for loadtest stop");
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("httpClientLoadtestEngine", () => {
	it("runs 20 GET requests across 2 VUs, writes a finished report, and does not log sends", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"content-type": "text/plain"});
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "cap-20"});
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 20,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.equal(eng.isRunning(), false);
			assert.deepEqual(s.listSendLogs(), []);
			const reports = lt.listReports(created.id);
			assert.equal(reports.length, 1);
			assert.equal(reports[0]!.status, "finished");
			const summary = reports[0]!.summary as {completed: number};
			assert.equal(summary.completed, 20);
		} finally {
			await close();
		}
	});

	it("counts every 500 as failed when status assertion expects 200", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(500, {"content-type": "text/plain"});
			res.end("nope");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "boom",
				method: "GET",
				url: `http://127.0.0.1:${port}/`,
				assertions: [{type: "status", op: "eq", value: 200}]
			});
			const created = lt.createLoadtest({name: "assert-500"});
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 10,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const report = lt.listReports(created.id)[0]!;
			const summary = report.summary as {completed: number; failed: number; errorRate: number | null};
			assert.equal(summary.failed, summary.completed);
			assert.equal(summary.errorRate, 1);
			assert.ok(summary.completed > 0);
		} finally {
			await close();
		}
	});

	it("records setup_failed when once-all sendRequest cannot connect and does not run main", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const down = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "down",
				method: "GET",
				url: "http://127.0.0.1:1/"
			});
			const main = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "main",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "setup-fail"});
			const opId = "op-down";
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 10,
				steps: [
					{
						kind: "ref",
						requestId: main.id,
						caseId: null,
						sortOrder: 0,
						preOps: [{id: opId, type: "sendRequest", requestId: down.id}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const reports = lt.listReports(created.id);
			assert.equal(reports.length, 1);
			assert.equal(reports[0]!.status, "setup_failed");
			const summary = reports[0]!.summary as {completed?: number};
			assert.equal(summary.completed ?? 0, 0);
		} finally {
			await close();
		}
	});

	it("throws 409 when a second startLoadtest is issued while the first is running", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "busy"});
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: 5,
				maxRequests: null,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			const snap = await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			assert.equal(snap.running, true);
			assert.equal(eng.isRunning(), true);
			assert.equal(eng.getCurrentRun()?.running, true);
			await assert.rejects(
				() => eng.startLoadtest({loadtestId: created.id, environmentId: null}),
				(e: Error & {statusCode?: number}) => e.statusCode === 409
			);
			eng.requestStop();
			await waitUntilStopped(eng);
		} finally {
			await close();
		}
	});

	it("does not persist env setVar to listEnvVars during a run", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const env = s.createEnvironment("mem");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "no-persist"});
			const opId = "op-set";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 4,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [{id: opId, type: "setVar", scope: "env", key: "during", value: "yes"}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "every-iter"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.equal(
				s.listEnvVars(env.id).find((v) => v.key === "during"),
				undefined
			);
			const report = lt.listReports(created.id)[0]!;
			assert.equal(report.status, "finished");
		} finally {
			await close();
		}
	});

	it("uses collection baseUrl over env unless once-all setVar made it sticky", async () => {
		const seen: string[] = [];
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const env = s.createEnvironment("dev");
			s.putEnvVar({
				environmentId: env.id,
				key: "baseUrl",
				value: `http://127.0.0.1:${port}/from-env`,
				isSecret: false
			});
			s.putCollectionVar({
				collectionId: col.id,
				key: "baseUrl",
				value: `http://127.0.0.1:${port}/from-col`,
				isSecret: false
			});
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: "{{baseUrl}}/x"
			});
			const createdColWins = lt.createLoadtest({name: "col-baseUrl"});
			lt.updateLoadtest(createdColWins.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: createdColWins.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/from-col/x"]);

			seen.length = 0;
			const opId = "op-base";
			const createdSticky = lt.createLoadtest({name: "sticky-baseUrl"});
			lt.updateLoadtest(createdSticky.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [
							{
								id: opId,
								type: "setVar",
								scope: "collection",
								key: "baseUrl",
								value: `http://127.0.0.1:${port}/from-setup`
							}
						],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: createdSticky.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/from-setup/x"]);
		} finally {
			await close();
		}
	});

	it("keeps once-all collection setVar for the main request URL", async () => {
		const seen: string[] = [];
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			s.putCollectionVar({collectionId: col.id, key: "token", value: "from-store", isSecret: false});
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/{{token}}`
			});
			const created = lt.createLoadtest({name: "col-setvar"});
			const opId = "op-token";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [{id: opId, type: "setVar", scope: "collection", key: "token", value: "from-setup"}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/from-setup"]);
		} finally {
			await close();
		}
	});

	it("resolveStepTimeoutMs prefers assembled timeout on ref steps", async () => {
		const {resolveStepTimeoutMs} = await import("../src/utils/httpClientLoadtestEngine.js");
		assert.equal(resolveStepTimeoutMs({kind: "ref", timeoutMs: 30000}, 1500), 1500);
		assert.equal(resolveStepTimeoutMs({kind: "manual", timeoutMs: 8000}, 30000), 8000);
		assert.equal(resolveStepTimeoutMs({kind: "manual", timeoutMs: 0}, 12000), 12000);
	});

	it("records a non-empty setup_failed sample for the once-all connect error", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const down = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "down",
				method: "GET",
				url: "http://127.0.0.1:1/"
			});
			const main = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "main",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "setup-sample"});
			const opId = "op-down";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 4,
				steps: [
					{
						kind: "ref",
						requestId: main.id,
						caseId: null,
						sortOrder: 0,
						preOps: [{id: opId, type: "sendRequest", requestId: down.id}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const loadtest = lt.getLoadtest(created.id);
			const stepId = loadtest.steps[0]!.id;
			const report = lt.listReports(created.id)[0]!;
			assert.equal(report.status, "setup_failed");
			const samples = report.samples as Record<string, Partial<Record<string, string[]>>>;
			const connect = samples[stepId]?.connect ?? [];
			assert.ok(connect.length > 0, "expected a connect sample");
			assert.ok(connect[0]!.length > 0, "expected non-empty sample text");
		} finally {
			await close();
		}
	});

	it("exposes loadtestId on the live snapshot", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "live-id"});
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: 5,
				maxRequests: null,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			const snap = await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			assert.equal(snap.loadtestId, created.id);
			assert.equal(snap.name, "live-id");
			assert.equal(eng.getCurrentRun()?.loadtestId, created.id);
			eng.requestStop();
			await waitUntilStopped(eng);
		} finally {
			await close();
		}
	});

	it("clears current when setup persist fails because the loadtest was deleted", async () => {
		const {port, close} = await listen(() => {
			/* hang until client timeout */
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const down = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "hang",
				method: "GET",
				url: `http://127.0.0.1:${port}/`,
				timeoutMs: 400
			});
			const main = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "main",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "deleted-during-setup"});
			const opId = "op-hang";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 4,
				steps: [
					{
						kind: "ref",
						requestId: main.id,
						caseId: null,
						sortOrder: 0,
						preOps: [{id: opId, type: "sendRequest", requestId: down.id}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			const pending = eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await new Promise((r) => setTimeout(r, 50));
			lt.deleteLoadtest(created.id);
			await pending.catch(() => undefined);
			assert.equal(eng.isRunning(), false);
		} finally {
			await close();
		}
	});

	it("rejects start when a step has a file form field", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const lt = await import("../src/utils/httpClientLoadtestStore.js");
		const eng = await import("../src/utils/httpClientLoadtestEngine.js");
		const col = s.createCollection("shop");
		const req = s.createRequest({
			collectionId: col.id,
			folderId: null,
			name: "upload",
			method: "POST",
			url: "http://127.0.0.1/",
			bodyMode: "multipart",
			formItems: [{id: "f1", key: "file", value: "", kind: "file", enabled: true}]
		});
		const created = lt.createLoadtest({name: "file-form"});
		lt.updateLoadtest(created.id, {
			vuTarget: 1,
			rampSeconds: 0,
			durationSeconds: 1,
			maxRequests: null,
			steps: [
				{
					kind: "ref",
					requestId: req.id,
					caseId: null,
					sortOrder: 0,
					preOps: [],
					preRun: [],
					assertions: []
				}
			]
		});
		await assert.rejects(
			() => eng.startLoadtest({loadtestId: created.id, environmentId: null}),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message.includes("文件表单")
		);
	});

	it("ignores step.assertions on ref steps and uses the saved request assertions", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"content-type": "text/plain"});
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "ignore-step-assert"});
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 4,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [],
						preRun: [],
						assertions: [{type: "bodyContains", value: "nope"}]
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const summary = lt.listReports(created.id)[0]!.summary as {failed: number; completed: number};
			assert.equal(summary.failed, 0);
			assert.ok(summary.completed > 0);
		} finally {
			await close();
		}
	});

	it("runs lite pm.sendRequest from a once-all script without sendHttp", async () => {
		const seen: string[] = [];
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "ping",
				method: "GET",
				url: `http://127.0.0.1:${port}/main`
			});
			const created = lt.createLoadtest({name: "pm-send"});
			const opId = "op-pm";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "ref",
						requestId: req.id,
						caseId: null,
						sortOrder: 0,
						preOps: [
							{
								id: opId,
								type: "script",
								code: `await pm.sendRequest({method: "GET", url: ${JSON.stringify(`http://127.0.0.1:${port}/nested`)}});`
							}
						],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-all"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.equal(eng.isRunning(), false);
			assert.ok(seen.includes("/nested"));
			assert.ok(seen.includes("/main"));
			assert.deepEqual(s.listSendLogs(), []);
			assert.equal(lt.listReports(created.id)[0]!.status, "finished");
		} finally {
			await close();
		}
	});

	it("regenerates Mock.js body on each request", async () => {
		const bodies: string[] = [];
		const {port, close} = await listen((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c as Buffer));
			req.on("end", () => {
				bodies.push(Buffer.concat(chunks).toString("utf8"));
				res.writeHead(200);
				res.end("ok");
			});
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "mock-body"});
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 8,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "m",
						method: "POST",
						url: `http://127.0.0.1:${port}/`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "json",
						bodyText: '{"n":"@integer(1,1000000)"}',
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.ok(bodies.length >= 2);
			const vals = bodies.map((b) => JSON.parse(b).n as number);
			assert.ok(vals.every((n) => Number.isInteger(n)));
			assert.ok(new Set(vals).size >= 2);
		} finally {
			await close();
		}
	});
});
