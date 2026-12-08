import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-routes-"));
	process.env.SQLITE_DIR = tmp;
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
		/* engine unused */
	}
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function buildApp() {
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
	const {httpClientRoutes} = await import("../src/routes/httpClient.js");
	const app = Fastify();
	await app.register(httpClientRoutes, {prefix: "/httpClient"});
	return app;
}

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

function parse(res: {body: string}) {
	return JSON.parse(res.body);
}

async function json(
	app: Awaited<ReturnType<typeof buildApp>>,
	opts: {
		method: "GET" | "POST" | "PATCH" | "DELETE";
		url: string;
		payload?: unknown;
	}
) {
	const res = await app.inject({
		method: opts.method,
		url: opts.url,
		payload: opts.payload as object | undefined
	});
	return parse(res);
}

async function waitUntilIdle(
	app: Awaited<ReturnType<typeof buildApp>>,
	ms = 15000
): Promise<void> {
	const t0 = Date.now();
	for (;;) {
		const cur = await json(app, {method: "GET", url: "/httpClient/loadtests/run/current"});
		assert.equal(cur.code, 200);
		if (cur.result == null || cur.result.running === false) return;
		if (Date.now() - t0 > ms) throw new Error("timeout waiting for loadtest idle");
		await new Promise((r) => setTimeout(r, 40));
	}
}

describe("httpClient loadtest routes", () => {
	it("POST create, PATCH steps, and GET inherit-preview for a real request", async () => {
		const app = await buildApp();
		try {
			const created = await json(app, {
				method: "POST",
				url: "/httpClient/loadtests",
				payload: {name: "login flow"}
			});
			assert.equal(created.code, 200);
			assert.equal(created.result.name, "login flow");
			assert.ok(created.result.id);
			assert.deepEqual(created.result.steps, []);

			const col = (
				await json(app, {
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).result;
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {preOps: [{type: "print", message: "COL-PRE"}]}
			});
			const req = (
				await json(app, {
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: null,
						name: "ping",
						method: "GET",
						url: "http://127.0.0.1/ping"
					}
				})
			).result;
			await app.inject({
				method: "PUT",
				url: `/httpClient/requests/${req.id}`,
				payload: {preOps: [{type: "print", message: "R-PRE"}]}
			});

			const patched = await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${created.result.id}`,
				payload: {
					vuTarget: 2,
					durationSeconds: 1,
					steps: [
						{
							kind: "ref",
							requestId: req.id,
							caseId: null,
							sortOrder: 0,
							preOps: [{id: "op1", type: "wait", ms: 1}],
							preRun: [
								{
									key: `collection:${col.id}:0`,
									source: "collection",
									sourceId: col.id,
									opIndex: 0,
									enabled: true,
									frequency: "once-all"
								}
							],
							assertions: []
						}
					]
				}
			});
			assert.equal(patched.code, 200);
			assert.equal(patched.result.steps.length, 1);
			assert.equal(patched.result.steps[0].requestId, req.id);
			const stepId = patched.result.steps[0].id;

			const preview = await json(app, {
				method: "GET",
				url: `/httpClient/loadtests/${created.result.id}/inherit-preview?requestId=${req.id}`
			});
			assert.equal(preview.code, 200);
			assert.ok(Array.isArray(preview.result.chain));
			assert.ok(Array.isArray(preview.result.postChain));
			assert.equal(preview.result.chain.length, 2);
			assert.equal(preview.result.chain[0].source, "collection");
			assert.equal(preview.result.aligned.entries.every((e: {frequency: string}) => e.frequency === "every-iter"), true);

			const withStep = await json(app, {
				method: "GET",
				url: `/httpClient/loadtests/${created.result.id}/inherit-preview?requestId=${req.id}&stepId=${stepId}`
			});
			assert.equal(withStep.code, 200);
			const colEntry = withStep.result.aligned.entries.find(
				(e: {source: string; opIndex: number}) => e.source === "collection" && e.opIndex === 0
			);
			assert.equal(colEntry?.frequency, "once-all");
			assert.ok(withStep.result.aligned.entries.some((e: {source: string}) => e.source === "step"));
		} finally {
			await app.close();
		}
	});

	it("POST start against an echo server, polls current until idle, then reports length 1 and current null", async () => {
		const app = await buildApp();
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"content-type": "text/plain"});
			res.end("ok");
		});
		try {
			const col = (
				await json(app, {
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).result;
			const req = (
				await json(app, {
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: null,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`
					}
				})
			).result;
			const created = (
				await json(app, {
					method: "POST",
					url: "/httpClient/loadtests",
					payload: {name: "echo"}
				})
			).result;
			await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${created.id}`,
				payload: {
					vuTarget: 1,
					rampSeconds: 0,
					durationSeconds: null,
					maxRequests: 8,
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
				}
			});

			const started = await json(app, {
				method: "POST",
				url: `/httpClient/loadtests/${created.id}/start`,
				payload: {environmentId: null}
			});
			assert.equal(started.code, 200);
			assert.equal(started.result.running, true);

			await waitUntilIdle(app);

			const reports = await json(app, {
				method: "GET",
				url: `/httpClient/loadtests/${created.id}/reports`
			});
			assert.equal(reports.code, 200);
			assert.equal(reports.result.length, 1);

			const current = await json(app, {
				method: "GET",
				url: "/httpClient/loadtests/run/current"
			});
			assert.equal(current.code, 200);
			assert.equal(current.result, null);

			const restricted = (await app.inject({
				method: "POST", url: `/httpClient/loadtests/${created.id}/start`,
				remoteAddress: "198.51.100.7", payload: {environmentId: null}
			})).json();
			assert.equal(restricted.code, 200);
			await waitUntilIdle(app);
			const deniedReports = await json(app, {
				method: "GET", url: `/httpClient/loadtests/${created.id}/reports`
			});
			assert.equal(deniedReports.result.length, 2);
			const deniedReport = deniedReports.result.find((report: {id: string}) => report.id !== reports.result[0].id);
			assert.ok(deniedReport);
			const details = await json(app, {
				method: "GET", url: `/httpClient/loadtests/${created.id}/reports/${deniedReport.id}`
			});
			assert.equal(details.code, 200);
			assert.match(JSON.stringify(details.result), /无法通过服务端访问回环地址/);
		} finally {
			await close();
			await app.close();
		}
	});

	it("POST start twice returns 409 while the first run is live", async () => {
		const app = await buildApp();
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const col = (
				await json(app, {
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).result;
			const req = (
				await json(app, {
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: null,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`
					}
				})
			).result;
			const created = (
				await json(app, {
					method: "POST",
					url: "/httpClient/loadtests",
					payload: {name: "busy"}
				})
			).result;
			await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${created.id}`,
				payload: {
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
				}
			});

			const first = await json(app, {
				method: "POST",
				url: `/httpClient/loadtests/${created.id}/start`,
				payload: {environmentId: null}
			});
			assert.equal(first.code, 200);
			assert.equal(first.result.running, true);

			const second = await json(app, {
				method: "POST",
				url: `/httpClient/loadtests/${created.id}/start`,
				payload: {environmentId: null}
			});
			assert.equal(second.code, 409);

			const stopped = await json(app, {
				method: "POST",
				url: "/httpClient/loadtests/run/stop"
			});
			assert.equal(stopped.code, 200);
			await waitUntilIdle(app);
		} finally {
			await close();
			await app.close();
		}
	});

	it("inherit-preview with stepId surfaces inheritChanged when fingerprints change", async () => {
		const app = await buildApp();
		try {
			const created = (
				await json(app, {
					method: "POST",
					url: "/httpClient/loadtests",
					payload: {name: "preview"}
				})
			).result;
			const col = (
				await json(app, {
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).result;
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {preOps: [{type: "print", message: "COL-PRE"}]}
			});
			const req = (
				await json(app, {
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: null,
						name: "ping",
						method: "GET",
						url: "http://127.0.0.1/ping"
					}
				})
			).result;
			const patched = await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${created.id}`,
				payload: {
					steps: [
						{
							kind: "ref",
							requestId: req.id,
							caseId: null,
							sortOrder: 0,
							preOps: [],
							preRun: [
								{
									key: `collection:${col.id}:0`,
									source: "collection",
									sourceId: col.id,
									opIndex: 0,
									enabled: true,
									frequency: "once-all",
									fingerprint: JSON.stringify({type: "print", message: "COL-PRE"})
								}
							],
							assertions: []
						}
					]
				}
			});
			const stepId = patched.result.steps[0].id;
			const same = await json(app, {
				method: "GET",
				url: `/httpClient/loadtests/${created.id}/inherit-preview?requestId=${req.id}&stepId=${stepId}`
			});
			assert.equal(same.code, 200);
			assert.equal(same.result.aligned.inheritChanged, false);
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {preOps: [{type: "print", message: "COL-PRE-CHANGED"}]}
			});
			const changed = await json(app, {
				method: "GET",
				url: `/httpClient/loadtests/${created.id}/inherit-preview?requestId=${req.id}&stepId=${stepId}`
			});
			assert.equal(changed.code, 200);
			assert.equal(changed.result.aligned.inheritChanged, true);
		} finally {
			await app.close();
		}
	});

	it("DELETE of the running loadtest stops it so a later start is not stuck", async () => {
		const app = await buildApp();
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const col = (
				await json(app, {
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).result;
			const req = (
				await json(app, {
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: null,
						name: "ping",
						method: "GET",
						url: `http://127.0.0.1:${port}/`
					}
				})
			).result;
			const created = (
				await json(app, {
					method: "POST",
					url: "/httpClient/loadtests",
					payload: {name: "to-delete"}
				})
			).result;
			await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${created.id}`,
				payload: {
					vuTarget: 1,
					rampSeconds: 0,
					durationSeconds: 8,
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
				}
			});
			const started = await json(app, {
				method: "POST",
				url: `/httpClient/loadtests/${created.id}/start`,
				payload: {environmentId: null}
			});
			assert.equal(started.code, 200);
			assert.equal(started.result.loadtestId, created.id);
			const deleted = await json(app, {
				method: "DELETE",
				url: `/httpClient/loadtests/${created.id}`
			});
			assert.equal(deleted.code, 200);
			const current = await json(app, {
				method: "GET",
				url: "/httpClient/loadtests/run/current"
			});
			assert.equal(current.result, null);
			const next = (
				await json(app, {
					method: "POST",
					url: "/httpClient/loadtests",
					payload: {name: "after-delete"}
				})
			).result;
			await json(app, {
				method: "PATCH",
				url: `/httpClient/loadtests/${next.id}`,
				payload: {
					vuTarget: 1,
					rampSeconds: 0,
					durationSeconds: null,
					maxRequests: 2,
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
				}
			});
			const startedAgain = await json(app, {
				method: "POST",
				url: `/httpClient/loadtests/${next.id}/start`,
				payload: {environmentId: null}
			});
			assert.equal(startedAgain.code, 200);
			assert.equal(startedAgain.result.running, true);
			await waitUntilIdle(app);
		} finally {
			await close();
			await app.close();
		}
	});
});
