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
			const full = report.summary as {
				min: number | null;
				avg: number | null;
				max: number | null;
				errorKinds: {assertion: number};
			};
			assert.equal(typeof full.min, "number");
			assert.equal(typeof full.avg, "number");
			assert.equal(typeof full.max, "number");
			assert.equal(full.errorKinds.assertion, summary.failed);
			const samples = report.samples as Array<{kind: string}>;
			assert.ok(Array.isArray(samples));
			assert.ok(samples.some((s) => s.kind === "assertion"));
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

	it("treats pre if then fail as skipRest so the main request still runs", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "pre-if-fail"});
			const opId = "op-if";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [
							{id: opId, type: "setVar", scope: "temp", key: "flag", value: "stop"},
							{
								id: "op-if-fail",
								type: "if",
								source: "var",
								key: "flag",
								op: "eq",
								value: "stop",
								then: "fail"
							}
						],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "every-iter"
							},
							{
								key: "step:op-if-fail:1",
								source: "step",
								sourceId: "op-if-fail",
								opIndex: 1,
								enabled: true,
								frequency: "every-iter"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const summary = lt.listReports(created.id)[0]!.summary as {
				completed: number;
				failed: number;
				preErrorCount: number;
			};
			assert.ok(hits >= 1, `expected main request to run, hits=${hits}`);
			assert.ok(summary.completed >= 1, `completed=${summary.completed}`);
			assert.equal(summary.failed, 0);
			assert.equal(summary.preErrorCount, 0);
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
			const samples = report.samples as Array<{
				stepId: string;
				kind: string;
				status: number;
				message: string;
			}>;
			assert.ok(Array.isArray(samples));
			const connect = samples.filter((s) => s.stepId === stepId && s.kind === "connect");
			assert.ok(connect.length > 0, "expected a connect sample");
			assert.equal(connect[0]!.status, 0);
			assert.ok(connect[0]!.message.length > 0, "expected non-empty sample text");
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

	it("still records other VUs when one VU throws before the report is written", async () => {
		let firstHit!: () => void;
		const sawFirst = new Promise<void>((resolve) => {
			firstHit = resolve;
		});
		const {port, close} = await listen((_req, res) => {
			firstHit();
			setTimeout(() => {
				res.writeHead(200);
				res.end("ok");
			}, 2000);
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
			const created = lt.createLoadtest({name: "one-vu-throws"});
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 1,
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
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await sawFirst;
			s.deleteRequest(req.id);
			await waitUntilStopped(eng);
			const summary = lt.listReports(created.id)[0]!.summary as {completed: number};
			assert.ok(
				summary.completed >= 1,
				`expected surviving in-flight request to be counted, got ${summary.completed}`
			);
		} finally {
			await close();
		}
	});

	it("keeps a completed 200 successful when its saved request disappears and it has no post ops", async () => {
		let received!: () => void;
		const sawRequest = new Promise<void>((resolve) => {
			received = resolve;
		});
		let pendingResponse: http.ServerResponse | undefined;
		const {port, close} = await listen((_req, res) => {
			pendingResponse = res;
			received();
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const col = s.createCollection("shop");
			const req = s.createRequest({
				collectionId: col.id,
				folderId: null,
				name: "deleted-after-send",
				method: "GET",
				url: `http://127.0.0.1:${port}/`
			});
			const created = lt.createLoadtest({name: "no-empty-post-materialize"});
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
						preOps: [],
						preRun: [],
						postOps: [],
						postRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await sawRequest;
			s.deleteRequest(req.id);
			pendingResponse!.writeHead(200);
			pendingResponse!.end("ok");
			await waitUntilStopped(eng);
			const summary = lt.listReports(created.id)[0]!.summary as {
				completed: number;
				failed: number;
				statusCounts: Record<string, number>;
			};
			assert.equal(summary.completed, 1);
			assert.equal(summary.failed, 0);
			assert.equal(summary.statusCounts["200"], 1);
		} finally {
			await close();
		}
	});

	it("sends requests when 100 VUs start at once with a 5s duration", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const env = s.createEnvironment("lt-env");
			s.replaceEnvVarMatrix([
				{
					key: "mallBaseUrl",
					defaultValue: "http://mall.example",
					values: {[env.id]: "http://mall-dev.example"}
				},
				{
					key: "oaBaseUrl",
					defaultValue: "http://oa.example",
					values: {[env.id]: "http://oa-dev.example"}
				}
			]);
			const created = lt.createLoadtest({name: "100-vu-5s"});
			lt.updateLoadtest(created.id, {
				vuTarget: 100,
				rampSeconds: 0,
				durationSeconds: 5,
				maxRequests: null,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "labels",
						method: "POST",
						url: `http://127.0.0.1:${port}/v1/labels`,
						path: [],
						query: [],
						headers: [{key: "content-type", value: "application/json", enabled: true}],
						formItems: [],
						bodyMode: "json",
						bodyText: JSON.stringify({
							color: "#0052EA",
							fontFamily: "Noto Sans SC",
							"fontSize|16-32": 16,
							"fontWeight|400-900": 400,
							"lineHeight|32-64": 32,
							"pixelRatio|2-5": 2,
							text: "@cname"
						}),
						authMode: "none",
						auth: {},
						timeoutMs: 30000,
						preOps: [],
						preRun: [],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: env.id});
			await waitUntilStopped(eng, 20000);
			const summary = lt.listReports(created.id)[0]!.summary as {completed: number};
			assert.ok(hits > 0, `server received no requests (hits=${hits})`);
			assert.ok(summary.completed > 0, `report completed=${summary.completed}`);
		} finally {
			await close();
		}
	});

	it("waits for in-flight requests after duration before writing the report", async () => {
		const {port, close} = await listen((_req, res) => {
			setTimeout(() => {
				res.writeHead(200);
				res.end("late");
			}, 1500);
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "wait-inflight"});
			lt.updateLoadtest(created.id, {
				vuTarget: 3,
				rampSeconds: 0,
				durationSeconds: 1,
				maxRequests: null,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "slow",
						method: "GET",
						url: `http://127.0.0.1:${port}/`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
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
			const summary = lt.listReports(created.id)[0]!.summary as {
				completed: number;
				statusCounts: Record<string, number>;
			};
			assert.ok(summary.completed >= 3, `expected in-flight requests to be counted, got ${summary.completed}`);
			assert.equal(summary.statusCounts["200"], summary.completed);
		} finally {
			await close();
		}
	});

	it("keeps a VU temp var across iterations and does not persist new env or collection names", async () => {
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
			const env = s.createEnvironment("dev");
			const created = lt.createLoadtest({name: "temp-iter"});
			const opSet = "op-set";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [
							{id: opSet, type: "setVar", scope: "temp", key: "tok", value: "abc"},
							{
								id: "op-env",
								type: "setVar",
								scope: "env",
								key: "brandNewEnv",
								value: "no-db"
							}
						],
						preRun: [
							{
								key: `step:${opSet}:0`,
								source: "step",
								sourceId: opSet,
								opIndex: 0,
								enabled: true,
								frequency: "once-vu"
							},
							{
								key: "step:op-env:1",
								source: "step",
								sourceId: "op-env",
								opIndex: 1,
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
			assert.deepEqual(seen, ["/abc", "/abc"]);
			assert.equal(
				s.listEnvVars(env.id).find((v) => v.key === "brandNewEnv"),
				undefined
			);
		} finally {
			await close();
		}
	});

	it("keeps an every-iter pre script env write for later VU requests without persisting it", async () => {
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
			const env = s.createEnvironment("dev");
			s.putEnvVar({environmentId: env.id, key: "tok", value: "seed", isSecret: false});
			const created = lt.createLoadtest({name: "pre-script-env"});
			const opId = "op-script";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [
							{
								id: opId,
								type: "script",
								code: `pm.environment.set("tok", "from-script")`
							}
						],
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
			assert.ok(seen.includes("/from-script"), `seen=${seen.join(",")}`);
			const listed = s.listEnvVars(env.id);
			assert.equal(listed.length, 1);
			assert.equal(listed[0]?.key, "tok");
			assert.equal(listed[0]?.value, "seed");
		} finally {
			await close();
		}
	});

	it("keeps an assertion script env write for the next VU request without persisting it", async () => {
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
			const env = s.createEnvironment("dev");
			s.putEnvVar({environmentId: env.id, key: "tok", value: "seed", isSecret: false});
			const created = lt.createLoadtest({name: "assertion-script-env"});
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [],
						preRun: [],
						assertions: [
							{
								type: "script",
								code: `pm.environment.set("tok", "from-assertion")`
							}
						]
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/seed", "/from-assertion"]);
			const listed = s.listEnvVars(env.id);
			assert.equal(listed.length, 1);
			assert.equal(listed[0]?.key, "tok");
			assert.equal(listed[0]?.value, "seed");
		} finally {
			await close();
		}
	});

	it("shares an env pool write with a later VU and still does not persist", async () => {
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
			const env = s.createEnvironment("dev");
			s.putEnvVar({environmentId: env.id, key: "tok", value: "seed", isSecret: false});
			const created = lt.createLoadtest({name: "share-env"});
			const opId = "op-env";
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 2,
				durationSeconds: 8,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [{id: opId, type: "setVar", scope: "env", key: "tok", value: "shared"}],
						preRun: [
							{
								key: `step:${opId}:0`,
								source: "step",
								sourceId: opId,
								opIndex: 0,
								enabled: true,
								frequency: "once-vu"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.ok(seen.includes("/shared"), `seen=${seen.join(",")}`);
			assert.equal(s.listEnvVars(env.id).find((v) => v.key === "tok")?.value, "seed");
		} finally {
			await close();
		}
	});

	it("does not let a stale post-assertion commit overwrite a newer env pool value", async () => {
		const seen: string[] = [];
		let firstResponse: http.ServerResponse | undefined;
		let secondResponse: http.ServerResponse | undefined;
		let thirdResponse: http.ServerResponse | undefined;
		const reply = (res: http.ServerResponse, body: string) => {
			res.writeHead(200, {"content-type": "text/plain"});
			res.end(body);
		};
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			if (seen.length === 1) {
				firstResponse = res;
				return;
			}
			if (seen.length === 2) {
				secondResponse = res;
				reply(firstResponse!, "writer");
				return;
			}
			if (seen.length === 3) {
				thirdResponse = res;
				reply(secondResponse!, "reader");
				return;
			}
			reply(thirdResponse!, "reader");
			reply(res, "reader");
		});
		try {
			const s = await import("../src/utils/httpClientStore.js");
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const env = s.createEnvironment("dev");
			s.putEnvVar({environmentId: env.id, key: "tok", value: "seed", isSecret: false});
			const created = lt.createLoadtest({name: "assertion-commit-race"});
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 4,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [],
						preRun: [],
						assertions: [
							{
								type: "script",
								code: `if (pm.response.text() === "writer") pm.environment.set("tok", "new")`
							}
						]
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: env.id});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/seed", "/seed", "/new", "/new"]);
		} finally {
			await close();
		}
	});

	it("setup_failed when once-all sets a temp var", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "once-all-temp"});
			const opId = "op-temp";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [{id: opId, type: "setVar", scope: "temp", key: "x", value: "1"}],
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
			assert.equal(lt.listReports(created.id)[0]!.status, "setup_failed");
		} finally {
			await close();
		}
	});

	it("does not persist a new collection var name from a ref step setVar", async () => {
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
			const created = lt.createLoadtest({name: "new-col"});
			const opId = "op-col";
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
						preOps: [{id: opId, type: "setVar", scope: "collection", key: "brandNewCol", value: "x"}],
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
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.equal(
				s.listCollectionVars(col.id).find((v) => v.key === "brandNewCol"),
				undefined
			);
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

	it("extracts in post-ops into a temp var used by the next iteration", async () => {
		let n = 0;
		const seen: string[] = [];
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			n += 1;
			res.writeHead(200, {"Content-Type": "application/json"});
			res.end(JSON.stringify({tok: n === 1 ? "abc" : "later"}));
		});
		try {
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "post-extract"});
			const opEx = "op-ex";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/{{tok}}`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [{id: "op-seed", type: "setVar", scope: "temp", key: "tok", value: "seed"}],
						preRun: [
							{
								key: "step:op-seed:0",
								source: "step",
								sourceId: "op-seed",
								opIndex: 0,
								enabled: true,
								frequency: "once-vu"
							}
						],
						postOps: [
							{
								id: opEx,
								type: "extract",
								source: "body",
								expr: "jsonpath",
								path: "$.tok",
								varKey: "tok",
								scope: "temp"
							}
						],
						postRun: [
							{
								key: `step:${opEx}:0`,
								source: "step",
								sourceId: opEx,
								opIndex: 0,
								enabled: true,
								frequency: "every-iter"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.deepEqual(seen, ["/seed", "/abc"]);
		} finally {
			await close();
		}
	});

	it("counts post if then fail as an assertion failure", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "post-if-fail"});
			const opIf = "op-if";
			lt.updateLoadtest(created.id, {
				vuTarget: 1,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 1,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [],
						preRun: [],
						postOps: [
							{
								id: opIf,
								type: "if",
								source: "status",
								op: "eq",
								value: "200",
								then: "fail"
							}
						],
						postRun: [
							{
								key: `step:${opIf}:0`,
								source: "step",
								sourceId: opIf,
								opIndex: 0,
								enabled: true,
								frequency: "every-iter"
							}
						],
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			const summary = lt.listReports(created.id)[0]!.summary as {failed: number; preErrorCount: number};
			assert.equal(summary.failed, 1);
			assert.equal(summary.preErrorCount, 0);
		} finally {
			await close();
		}
	});

	it("runs post once-all only once across concurrent VUs", async () => {
		let postRuns = 0;
		const {port, close} = await listen((req, res) => {
			if (req.url === "/post-once") postRuns += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const lt = await import("../src/utils/httpClientLoadtestStore.js");
			const eng = await import("../src/utils/httpClientLoadtestEngine.js");
			const created = lt.createLoadtest({name: "post-once-all-race"});
			const waitId = "op-post-wait";
			const scriptId = "op-post-script";
			lt.updateLoadtest(created.id, {
				vuTarget: 2,
				rampSeconds: 0,
				durationSeconds: null,
				maxRequests: 2,
				steps: [
					{
						kind: "manual",
						requestId: null,
						caseId: null,
						sortOrder: 0,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/main`,
						path: [],
						query: [],
						headers: [],
						formItems: [],
						bodyMode: "none",
						bodyText: "",
						authMode: "none",
						auth: {},
						timeoutMs: 5000,
						preOps: [],
						preRun: [],
						postOps: [
							{id: waitId, type: "wait", ms: 50},
							{
								id: scriptId,
								type: "script",
								code: `await pm.sendRequest({method: "GET", url: ${JSON.stringify(`http://127.0.0.1:${port}/post-once`)}});`
							}
						],
						postRun: [waitId, scriptId].map((id, opIndex) => ({
							key: `step:${id}:${opIndex}`,
							source: "step" as const,
							sourceId: id,
							opIndex,
							enabled: true,
							frequency: "once-all" as const
						})),
						assertions: []
					}
				]
			});
			await eng.startLoadtest({loadtestId: created.id, environmentId: null});
			await waitUntilStopped(eng);
			assert.equal(postRuns, 1);
		} finally {
			await close();
		}
	});
});
