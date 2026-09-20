import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";
import type {HttpSendInput} from "../src/utils/httpClientSend.js";
import type {HttpOp} from "../src/utils/httpClientTypes.js";

let tmp: string;
let colId: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-ops-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	const s = await import("../src/utils/httpClientStore.js");
	ensureVaultDb();
	colId = s.createCollection("shop").id;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function base(over: Partial<HttpSendInput> & Pick<HttpSendInput, "url">): HttpSendInput {
	return {
		collectionId: colId,
		environmentId: null,
		method: "GET",
		query: [],
		headers: [],
		bodyMode: "none",
		bodyText: "",
		authMode: "none",
		auth: {},
		timeoutMs: 8000,
		...over
	};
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

describe("evalJsonPath", () => {
	it("reads nested keys and array indexes", async () => {
		const {evalJsonPath} = await import("../src/utils/httpClientOps.js");
		const data = {a: {b: [{c: 3}, {c: 4}]}};
		assert.equal(evalJsonPath(data, "$.a.b[1].c"), 4);
		assert.equal(evalJsonPath(data, "$"), data);
	});
});

describe("httpClientOps send pipeline", () => {
	it("wait + extract jsonpath into temp var used by next request url", async () => {
		const {port, close} = await listen((req, res) => {
			if (req.url === "/token") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({token: "abc"}));
				return;
			}
			if (req.url === "/abc") {
				res.writeHead(200);
				res.end("ok");
				return;
			}
			res.writeHead(404);
			res.end("no");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/token`,
					preOps: [{type: "wait", ms: 20}],
					postOps: [
						{
							type: "extract",
							source: "body",
							expr: "jsonpath",
							path: "$.token",
							varKey: "t"
						}
					],
					assertions: [{type: "status", op: "eq", value: 200}]
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.tests.some((t) => t.passed && /status/i.test(t.name)));
			const r2 = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/{{t}}`,
					preOps: [
						{type: "setVar", scope: "temp", key: "t", value: "abc"}
					]
				})
			);
			assert.equal(r2.status, 200);
			assert.equal(r2.body, "ok");
		} finally {
			await close();
		}
	});

	it("temp overlays collection which overlays env on the request url", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("dev");
		s.putEnvVar({environmentId: env.id, key: "path", value: "/env", isSecret: false});
		s.putCollectionVar({collectionId: colId, key: "path", value: "/col", isSecret: false});
		const seen: string[] = [];
		const {port, close} = await listen((req, res) => {
			seen.push(req.url ?? "");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r1 = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}{{path}}`,
					environmentId: env.id
				})
			);
			assert.equal(r1.status, 200);
			const r2 = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}{{path}}`,
					environmentId: env.id,
					preOps: [{type: "setVar", scope: "temp", key: "path", value: "/temp"}]
				})
			);
			assert.equal(r2.status, 200);
			assert.deepEqual(seen, ["/col", "/temp"]);
		} finally {
			await close();
		}
	});

	it("pre setHeader interpolates vars onto the outgoing request", async () => {
		const seen: Record<string, string | undefined> = {};
		const {port, close} = await listen((req, res) => {
			seen.authorization = req.headers.authorization;
			seen.xApp = req.headers["x-app"] as string | undefined;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					headers: [{key: "X-App", value: "old", enabled: true}],
					preOps: [
						{type: "setVar", scope: "temp", key: "token", value: "abc"},
						{type: "setHeader", key: "Authorization", value: "Bearer {{token}}"},
						{type: "setHeader", key: "x-app", value: "new"}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(seen.authorization, "Bearer abc");
			assert.equal(seen.xApp, "new");
		} finally {
			await close();
		}
	});

	it("pre setHeader blank key is 400", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1/",
						preOps: [{type: "setHeader", key: "  ", value: "x"}]
					})
				),
			(err: unknown) => {
				assert.equal((err as {statusCode: number}).statusCode, 400);
				assert.match((err as Error).message, /请求头名称不能为空/);
				return true;
			}
		);
	});

	it("failed assertion still returns http 200", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("hello");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					assertions: [{type: "bodyContains", value: "nope"}]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(r.tests[0].passed, false);
		} finally {
			await close();
		}
	});

	it("setVar env persists; temp does not", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("dev");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					environmentId: env.id,
					preOps: [
						{type: "setVar", scope: "env", key: "persisted", value: "yes"},
						{type: "setVar", scope: "temp", key: "ephemeral", value: "no"}
					]
				})
			);
			assert.equal(s.listEnvVars(env.id).find((v) => v.key === "persisted")?.value, "yes");
			assert.equal(
				s.listEnvVars(env.id).find((v) => v.key === "ephemeral"),
				undefined
			);
		} finally {
			await close();
		}
	});

	it("setVar env does not write the table when persistVars is false", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {runOps} = await import("../src/utils/httpClientOps.js");
		type OpsRuntime = import("../src/utils/httpClientOps.js").OpsRuntime;
		const env = s.createEnvironment("mem-only");
		const runtime: OpsRuntime = {
			vars: {},
			url: "http://x",
			headers: {},
			method: "GET",
			collectionId: colId,
			environmentId: env.id,
			envKeys: new Set(),
			collectionKeys: new Set(),
			tempKeys: new Set(),
			logs: [],
			tests: [],
			persistVars: false
		};
		await runOps([{type: "setVar", scope: "env", key: "persisted", value: "yes"}], runtime);
		assert.equal(runtime.vars.persisted, "yes");
		assert.equal(s.listEnvVars(env.id).find((v) => v.key === "persisted"), undefined);
	});

	it("rejects temp setVar when allowTempSet is false", async () => {
		const {runOps} = await import("../src/utils/httpClientOps.js");
		type OpsRuntime = import("../src/utils/httpClientOps.js").OpsRuntime;
		const runtime: OpsRuntime = {
			vars: {},
			url: "http://x",
			headers: {},
			method: "GET",
			collectionId: colId,
			environmentId: null,
			envKeys: new Set(),
			collectionKeys: new Set(),
			tempKeys: new Set(),
			logs: [],
			tests: [],
			persistVars: false,
			allowTempSet: false
		};
		await assert.rejects(
			() => runOps([{type: "setVar", scope: "temp", key: "x", value: "1"}], runtime),
			(err: unknown) => {
				assert.match((err as Error).message, /全场一次不能设置临时变量/);
				return true;
			}
		);
	});

	it("rejects collection setVar when allowCollectionSet is false", async () => {
		const {runOps} = await import("../src/utils/httpClientOps.js");
		type OpsRuntime = import("../src/utils/httpClientOps.js").OpsRuntime;
		const runtime: OpsRuntime = {
			vars: {},
			url: "http://x",
			headers: {},
			method: "GET",
			collectionId: "",
			environmentId: null,
			envKeys: new Set(),
			collectionKeys: new Set(),
			tempKeys: new Set(),
			logs: [],
			tests: [],
			persistVars: false,
			allowCollectionSet: false
		};
		await assert.rejects(
			() => runOps([{type: "setVar", scope: "collection", key: "x", value: "1"}], runtime),
			(err: unknown) => {
				assert.match((err as Error).message, /手填步骤不能设置集合变量/);
				return true;
			}
		);
	});

	it("pre if then fail skips remaining ops when preIfThenFail is skipRest", async () => {
		const {runOps} = await import("../src/utils/httpClientOps.js");
		type OpsRuntime = import("../src/utils/httpClientOps.js").OpsRuntime;
		const runtime: OpsRuntime = {
			vars: {flag: "stop"},
			url: "http://x",
			headers: {},
			method: "GET",
			collectionId: colId,
			environmentId: null,
			envKeys: new Set(),
			collectionKeys: new Set(),
			tempKeys: new Set(["flag"]),
			logs: [],
			tests: [],
			preIfThenFail: "skipRest"
		};
		await runOps(
			[
				{type: "if", source: "var", key: "flag", op: "eq", value: "stop", then: "fail"},
				{type: "print", message: "SHOULD_SKIP"}
			],
			runtime
		);
		assert.ok(runtime.logs.some((l) => /跳过后续/.test(l)));
		assert.ok(!runtime.logs.some((l) => /SHOULD_SKIP/.test(l)));
		assert.equal(runtime.tests.length, 0);
	});

	it("await pm.sendRequest raw does not run nested processors", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.writeHead(200);
			res.end(JSON.stringify({n: hits}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const nestedUrl = `http://127.0.0.1:${port}/nested`;
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/main`,
					preScript: `
						const res = await pm.sendRequest({method: "GET", url: ${JSON.stringify(nestedUrl)}});
						pm.environment.set("fromRaw", String(res.code));
					`
				})
			);
			assert.equal(r.status, 200);
			assert.equal(hits, 2);
		} finally {
			await close();
		}
	});

	it("await pm.sendRequest raw keeps query string from url", async () => {
		let seenUrl = "";
		const {port, close} = await listen((req, res) => {
			if (req.url?.startsWith("/nested")) seenUrl = req.url ?? "";
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const nestedUrl = `http://127.0.0.1:${port}/nested?a=1`;
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/main`,
					preScript: `
						await pm.sendRequest({method: "GET", url: ${JSON.stringify(nestedUrl)}});
					`
				})
			);
			assert.equal(r.status, 200);
			assert.match(seenUrl, /\?a=1/);
		} finally {
			await close();
		}
	});

	it("chained saved request shares temp vars; cycle is rejected", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			if (req.url === "/a") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({id: "x"}));
				return;
			}
			res.writeHead(200);
			res.end("b");
		});
		try {
			const a = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "A",
				method: "GET",
				url: `http://127.0.0.1:${port}/a`,
				postOps: [
					{
						type: "extract",
						source: "body",
						expr: "jsonpath",
						path: "$.id",
						varKey: "id"
					}
				]
			});
			const b = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "B",
				method: "GET",
				url: `http://127.0.0.1:${port}/b`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/a`,
					requestId: a.id,
					postOps: [
						{
							type: "extract",
							source: "body",
							expr: "jsonpath",
							path: "$.id",
							varKey: "id"
						},
						{type: "sendRequest", requestId: b.id}
					]
				})
			);
			assert.equal(r.status, 200);

			const loop = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "loop",
				method: "GET",
				url: `http://127.0.0.1:${port}/a`
			});
			s.updateRequest(loop.id, {
				preOps: [{type: "sendRequest", requestId: loop.id}]
			});
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/a`,
							requestId: loop.id,
							preOps: [{type: "sendRequest", requestId: loop.id}]
						})
					),
				/循环|cycle|深度/i
			);
		} finally {
			await close();
		}
	});

	it("chain depth cap is 5", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const ids: string[] = [];
			for (let i = 0; i < 6; i++) {
				ids.push(
					s.createRequest({
						collectionId: colId,
						folderId: null,
						name: `d${i}`,
						method: "GET",
						url: `http://127.0.0.1:${port}/`
					}).id
				);
			}
			for (let i = 0; i < 5; i++) {
				s.updateRequest(ids[i], {
					postOps: [{type: "sendRequest", requestId: ids[i + 1]}]
				});
			}
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/`,
							requestId: ids[0],
							postOps: [{type: "sendRequest", requestId: ids[1]}]
						})
					),
				/深度|depth/i
			);
		} finally {
			await close();
		}
	});

	it("send log stores snapshot and sendSnapshot replays without updating the request", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/login`
			});
			const before = s.getRequest(login.id);
			const {sendHttp, sendSnapshot} = await import("../src/utils/httpClientSend.js");
			await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/me`,
					preOps: [{type: "sendRequest", requestId: login.id}]
				})
			);
			const logs = s.listSendLogs();
			assert.equal(logs.every((l) => l.snapshot != null), true);
			const urls = logs.map((l) => l.snapshot!.url);
			assert.equal(urls.some((u) => /\/login$/.test(u)), true);
			assert.equal(urls.some((u) => /\/me$/.test(u)), true);

			const meLog = logs.find((l) => /\/me$/.test(l.snapshot!.url));
			assert.ok(meLog?.snapshot);
			const replay = await sendSnapshot(meLog.snapshot, null);
			assert.equal(replay.status, meLog.status);
			assert.equal(replay.status, 200);

			const after = s.getRequest(login.id);
			assert.equal(after.url, before.url);
			assert.equal(after.method, before.method);
			assert.match(after.url, /\/login$/);
			assert.equal(after.method, "GET");
		} finally {
			await close();
		}
	});

	it("snapshotFromLogOrThrow rejects null snapshot with 400", async () => {
		const {snapshotFromLogOrThrow} = await import("../src/utils/httpClientSend.js");
		assert.throws(
			() => snapshotFromLogOrThrow(null),
			(err: unknown) => {
				assert.equal((err as {statusCode: number}).statusCode, 400);
				assert.match((err as Error).message, /旧记录没有快照/);
				return true;
			}
		);
	});
});

describe("http request cases", () => {
	it("createRequest adds a default case; case send uses request url", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const {port, close} = await listen((req, res) => {
			res.writeHead(req.url === "/req" ? 200 : 201);
			res.end(req.url ?? "");
		});
		try {
			const req = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/req`
			});
			const listed = s.listRequestSummaries(colId);
			assert.equal(listed[0].cases.length, 1);
			assert.equal(listed[0].cases[0].name, "默认用例");
			const cse = s.getRequestCase(listed[0].cases[0].id);
			assert.equal(cse.url, req.url);
			getVaultDb()
				.prepare(`UPDATE http_request_case SET url = ? WHERE id = ?`)
				.run(`http://127.0.0.1:${port}/case`, cse.id);
			const {inputFromSaved, sendHttp} = await import("../src/utils/httpClientSend.js");
			const input = inputFromSaved(req.id, cse.id, null);
			assert.equal(input.method, "GET");
			assert.match(input.url, /\/req$/);
			const r = await sendHttp(input);
			assert.equal(r.status, 200);
			assert.match(r.actualRequest.url, /\/req$/);
			s.deleteRequestCase(cse.id);
			assert.equal(s.listRequestSummaries(colId)[0].cases.length, 0);
			const again = inputFromSaved(req.id, null, null);
			assert.match(again.url, /\/req$/);
			const r2 = await sendHttp(again);
			assert.equal(r2.status, 200);
		} finally {
			await close();
		}
	});
});

describe("sendRequest extras", () => {
	it("pre sendRequest can extract, assert, and print from nested response", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			if (req.url === "/token") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({token: "abc"}));
				return;
			}
			if (req.url === "/abc") {
				res.writeHead(200);
				res.end("ok");
				return;
			}
			res.writeHead(404);
			res.end("no");
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/token`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/{{t}}`,
					preOps: [
						{
							type: "sendRequest",
							requestId: login.id,
							extracts: [
								{
									source: "body",
									expr: "jsonpath",
									path: "$.token",
									varKey: "t",
									scope: "temp"
								}
							],
							assertions: [{type: "status", op: "eq", value: 200}],
							prints: [{type: "status"}, {type: "jsonpath", path: "$.token"}]
						}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(r.body, "ok");
			assert.ok(r.tests.some((t) => t.passed && /status/i.test(t.name)));
			assert.ok(r.logs.some((line) => /发送/.test(line) && /200/.test(line)));
			assert.ok(r.logs.some((line) => /abc/.test(line)));
		} finally {
			await close();
		}
	});

	it("resolveSendRequestChildren uses ops when present even if empty", async () => {
		const {resolveSendRequestChildren} = await import("../src/utils/httpClientOps.js");
		const extract = {
			source: "body" as const,
			expr: "jsonpath" as const,
			path: "$.token",
			varKey: "t",
			scope: "temp" as const
		};
		assert.deepEqual(
			resolveSendRequestChildren({
				type: "sendRequest",
				requestId: "x",
				ops: [],
				extracts: [extract],
				prints: [{type: "status"}]
			}),
			[]
		);
		assert.deepEqual(
			resolveSendRequestChildren({
				type: "sendRequest",
				requestId: "x",
				extracts: [extract],
				prints: [{type: "status"}]
			}),
			[
				{kind: "extract", ...extract},
				{kind: "print", type: "status"}
			]
		);
	});

	it("sendRequest ops: [] does not apply legacy extracts", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			if (req.url === "/token") {
				res.writeHead(200, {"content-type": "application/json"});
				res.end(JSON.stringify({token: "abc"}));
				return;
			}
			res.writeHead(200);
			res.end(req.url ?? "");
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/token`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/{{t}}`,
							preOps: [
								{
									type: "sendRequest",
									requestId: login.id,
									ops: [],
									extracts: [
										{
											source: "body",
											expr: "jsonpath",
											path: "$.token",
											varKey: "t",
											scope: "temp"
										}
									]
								}
							]
						})
					),
				(e: Error) => e.message.includes("未定义的变量 t")
			);
		} finally {
			await close();
		}
	});

	it("sendRequest ops run in order and if skipRest skips later children", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"content-type": "application/json"});
			res.end(JSON.stringify({token: "abc"}));
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/token`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{
							type: "sendRequest",
							requestId: login.id,
							ops: [
								{
									kind: "extract",
									source: "body",
									expr: "jsonpath",
									path: "$.token",
									varKey: "t",
									scope: "temp"
								},
								{
									kind: "if",
									source: "status",
									op: "eq",
									value: "200",
									then: "skipRest"
								},
								{kind: "print", type: "text", value: "AFTER_SKIP"}
							]
						},
						{type: "print", message: "t={{t}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /t=abc/.test(l)), JSON.stringify(r.logs));
			assert.ok(!r.logs.some((l) => /AFTER_SKIP/.test(l)), JSON.stringify(r.logs));
		} finally {
			await close();
		}
	});

	it("sendRequest custom extract writes typed value and interpolates vars", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "GET",
				url: `http://127.0.0.1:${port}/token`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "id", value: "7"},
						{
							type: "sendRequest",
							requestId: login.id,
							ops: [
								{
									kind: "extract",
									source: "custom",
									varKey: "t",
									value: "user-{{id}}",
									scope: "temp"
								}
							]
						},
						{type: "print", message: "t={{t}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /t=user-7/.test(l)), JSON.stringify(r.logs));
		} finally {
			await close();
		}
	});
});

describe("debug print op", () => {
	it("prints free text and interpolates vars without failing on missing names", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "token", value: "abc"},
						{type: "print", message: "token={{token}} missing={{nope}} hello"}
					]
				})
			);
			assert.equal(r.status, 200);
			const line = r.logs.find((l) => /调试/.test(l));
			assert.ok(line);
			assert.match(line!, /token=abc/);
			assert.match(line!, /\{\{nope\}\}/);
			assert.match(line!, /hello/);
		} finally {
			await close();
		}
	});
});

describe("visual if / richer assertions", () => {
	it("if var matches then skipRest skips later preOps", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "flag", value: "skip"},
						{
							type: "if",
							source: "var",
							key: "flag",
							op: "eq",
							value: "skip",
							then: "skipRest"
						},
						{type: "setVar", scope: "temp", key: "later", value: "nope"}
					],
					postOps: [{type: "print", message: "later={{later}}"}]
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.logs.some((l) => /later=\{\{later\}\}/.test(l)));
		} finally {
			await close();
		}
	});

	it("post if jsonpath then skipRest skips later extracts", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"Content-Type": "application/json"});
			res.end(JSON.stringify({code: 1}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					postOps: [
						{
							type: "if",
							source: "jsonpath",
							key: "$.code",
							op: "neq",
							value: "0",
							then: "skipRest"
						},
						{
							type: "extract",
							source: "body",
							expr: "jsonpath",
							path: "$.code",
							varKey: "code"
						},
						{type: "print", message: "AFTER_SKIP"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /跳过后续/.test(l)));
			assert.ok(!r.logs.some((l) => /AFTER_SKIP/.test(l)));
		} finally {
			await close();
		}
	});

	it("if then fail records a failed test after HTTP", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					postOps: [
						{
							type: "if",
							source: "status",
							op: "eq",
							value: "200",
							then: "fail"
						}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.tests.some((t) => !t.passed && /判断/.test(t.name)));
		} finally {
			await close();
		}
	});

	it("pre if then fail aborts before sending", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/`,
							preOps: [
								{type: "setVar", scope: "temp", key: "flag", value: "stop"},
								{
									type: "if",
									source: "var",
									key: "flag",
									op: "eq",
									value: "stop",
									then: "fail"
								}
							]
						})
					),
				(err: unknown) => {
					assert.ok(err && typeof err === "object" && "statusCode" in err);
					assert.equal((err as {statusCode: number}).statusCode, 400);
					assert.match((err as Error).message, /前置判断/);
					return true;
				}
			);
			assert.equal(hits, 0);
		} finally {
			await close();
		}
	});

	it("assertions: exists, empty, notContains, numeric gt, var eq", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200, {"Content-Type": "application/json", "X-Tok": "abc"});
			res.end(JSON.stringify({token: "xyz", items: []}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [{type: "setVar", scope: "temp", key: "expectTok", value: "xyz"}],
					assertions: [
						{type: "status", op: "lt", value: 400},
						{type: "jsonpath", path: "$.token", op: "exists"},
						{type: "jsonpath", path: "$.items", op: "empty"},
						{type: "jsonpath", path: "$.token", op: "eq", value: "{{expectTok}}"},
						{type: "header", name: "x-tok", op: "contains", value: "ab"},
						{type: "bodyContains", op: "notContains", value: "secret"},
						{type: "var", key: "expectTok", op: "eq", value: "xyz"}
					]
				})
			);
			assert.equal(r.tests.length, 7);
			assert.ok(r.tests.every((t) => t.passed), JSON.stringify(r.tests));
		} finally {
			await close();
		}
	});
});

describe("step when + last sendRequest snap", () => {
	it("pre if can skipRest using nested sendRequest status", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		let mainHits = 0;
		const {port, close} = await listen((req, res) => {
			if (req.url === "/auth") {
				res.writeHead(401);
				res.end("no");
				return;
			}
			mainHits += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const auth = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "auth",
				method: "GET",
				url: `http://127.0.0.1:${port}/auth`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "sendRequest", requestId: auth.id},
						{
							type: "if",
							source: "status",
							op: "neq",
							value: "200",
							then: "skipRest"
						},
						{type: "print", message: "AFTER_SKIP"}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(mainHits, 1);
			assert.ok(r.logs.some((l) => /跳过后续/.test(l)));
			assert.ok(!r.logs.some((l) => /AFTER_SKIP/.test(l)));
		} finally {
			await close();
		}
	});

	it("pre if then fail uses nested sendRequest status and does not send main", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		let mainHits = 0;
		const {port, close} = await listen((req, res) => {
			if (req.url === "/auth") {
				res.writeHead(500);
				res.end("no");
				return;
			}
			mainHits += 1;
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const auth = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "auth",
				method: "GET",
				url: `http://127.0.0.1:${port}/auth`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/`,
							preOps: [
								{type: "sendRequest", requestId: auth.id},
								{
									type: "if",
									source: "status",
									op: "neq",
									value: "200",
									then: "fail"
								}
							]
						})
					),
				(err: unknown) => {
					assert.equal((err as {statusCode: number}).statusCode, 400);
					assert.match((err as Error).message, /前置判断/);
					return true;
				}
			);
			assert.equal(mainHits, 0);
		} finally {
			await close();
		}
	});

	it("when false skips only that step", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "flag", value: "no"},
						{
							type: "setVar",
							scope: "temp",
							key: "secret",
							value: "x",
							when: {source: "var", key: "flag", op: "eq", value: "yes"}
						},
						{type: "print", message: "secret={{secret}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /跳过本步骤/.test(l)));
			assert.ok(r.logs.some((l) => /secret=\{\{secret\}\}/.test(l)));
		} finally {
			await close();
		}
	});

	it("when true still runs the step", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "flag", value: "yes"},
						{
							type: "setVar",
							scope: "temp",
							key: "secret",
							value: "x",
							when: {source: "var", key: "flag", op: "eq", value: "yes"}
						},
						{type: "print", message: "secret={{secret}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /secret=x/.test(l)));
		} finally {
			await close();
		}
	});

	it("post if uses main response, not leftover pre sendRequest", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			if (req.url === "/auth") {
				res.writeHead(401);
				res.end("no");
				return;
			}
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const auth = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "auth",
				method: "GET",
				url: `http://127.0.0.1:${port}/auth`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [{type: "sendRequest", requestId: auth.id}],
					postOps: [
						{
							type: "if",
							source: "status",
							op: "eq",
							value: "200",
							then: "skipRest"
						},
						{type: "print", message: "AFTER_SKIP"}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.logs.some((l) => /跳过后续/.test(l)));
			assert.ok(!r.logs.some((l) => /AFTER_SKIP/.test(l)));
		} finally {
			await close();
		}
	});

	it("pre when url contains runs only the matching step", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/shop/items`,
					preOps: [
						{
							type: "setVar",
							scope: "temp",
							key: "who",
							value: "shop",
							when: {source: "url", op: "contains", value: "/shop/"}
						},
						{
							type: "setVar",
							scope: "temp",
							key: "who",
							value: "admin",
							when: {source: "url", op: "contains", value: "/admin/"}
						},
						{type: "print", message: "who={{who}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /who=shop/.test(l)), JSON.stringify(r.logs));
			assert.ok(!r.logs.some((l) => /who=admin/.test(l)));
		} finally {
			await close();
		}
	});

	it("url condition interpolates vars and ignores query string", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/{{area}}/items?x=shop`,
					preOps: [
						{type: "setVar", scope: "temp", key: "area", value: "admin"},
						{
							type: "setVar",
							scope: "temp",
							key: "leaked",
							value: "yes",
							when: {source: "url", op: "contains", value: "x=shop"}
						},
						{
							type: "setVar",
							scope: "temp",
							key: "who",
							value: "admin",
							when: {source: "url", op: "contains", value: "/admin/"}
						},
						{type: "print", message: "leaked={{leaked}} who={{who}}"}
					]
				})
			);
			const line = r.logs.find((l) => /leaked=/.test(l));
			assert.ok(line);
			assert.match(line!, /leaked=\{\{leaked\}\}/);
			assert.match(line!, /who=admin/);
		} finally {
			await close();
		}
	});

	it("records nested HTTP before that request's own post sendRequest", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			if (req.url === "/login") {
				res.writeHead(201);
				res.end(JSON.stringify({ok: true}));
				return;
			}
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const hook = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "hook",
				method: "GET",
				url: `http://127.0.0.1:${port}/hook`
			});
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "POST",
				url: `http://127.0.0.1:${port}/login`,
				postOps: [{type: "sendRequest", requestId: hook.id}]
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/me`,
					preOps: [{type: "sendRequest", requestId: login.id}]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(r.postRequests.length, 0);
			assert.equal(r.preRequests.length, 2);
			assert.match(r.preRequests[0].actualRequest.url, /\/login$/);
			assert.match(r.preRequests[1].actualRequest.url, /\/hook$/);
		} finally {
			await close();
		}
	});

	it("records pre sendRequest on preRequests not postRequests", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((req, res) => {
			res.writeHead(req.url === "/login" ? 201 : 200);
			res.end(req.url === "/login" ? JSON.stringify({ok: true}) : "ok");
		});
		try {
			const login = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "login",
				method: "POST",
				url: `http://127.0.0.1:${port}/login`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/me`,
					preOps: [{type: "sendRequest", requestId: login.id}]
				})
			);
			assert.equal(r.status, 200);
			assert.equal(r.preRequests.length, 1);
			assert.equal(r.postRequests.length, 0);
			assert.equal(r.preRequests[0].status, 201);
			assert.match(r.preRequests[0].actualRequest.url, /\/login$/);
			assert.equal(r.preRequests[0].actualRequest.method, "POST");
		} finally {
			await close();
		}
	});

	it("records post sendRequest on postRequests", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const hook = s.createRequest({
				collectionId: colId,
				folderId: null,
				name: "hook",
				method: "GET",
				url: `http://127.0.0.1:${port}/hook`
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/me`,
					postOps: [{type: "sendRequest", requestId: hook.id}]
				})
			);
			assert.equal(r.preRequests.length, 0);
			assert.equal(r.postRequests.length, 1);
			assert.match(r.postRequests[0].actualRequest.url, /\/hook$/);
		} finally {
			await close();
		}
	});

	it("records pre script pm.sendRequest on preRequests", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const nestedUrl = `http://127.0.0.1:${port}/nested`;
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/main`,
					preScript: `await pm.sendRequest({method: "GET", url: ${JSON.stringify(nestedUrl)}});`
				})
			);
			assert.equal(r.preRequests.length, 1);
			assert.equal(r.postRequests.length, 0);
			assert.equal(r.preRequests[0].actualRequest.url, nestedUrl);
		} finally {
			await close();
		}
	});
});

function nestIfBlocks(depth: number, inner: HttpOp[]): HttpOp {
	let op: HttpOp = {
		type: "ifBlock",
		branches: [{kind: "if", cond: {join: "and", items: []}, ops: inner}]
	};
	for (let i = 1; i < depth; i++) {
		op = {
			type: "ifBlock",
			branches: [{kind: "if", cond: {join: "and", items: []}, ops: [op]}]
		};
	}
	return op;
}

describe("ifBlock + condition trees", () => {
	it("picks the first matching branch and runs else when none match", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "flag", value: "b"},
						{
							type: "ifBlock",
							branches: [
								{
									kind: "if",
									cond: {source: "var", key: "flag", op: "eq", value: "a"},
									ops: [{type: "setVar", scope: "temp", key: "picked", value: "BRANCH_A"}]
								},
								{
									kind: "elseIf",
									cond: {source: "var", key: "flag", op: "eq", value: "b"},
									ops: [{type: "setVar", scope: "temp", key: "picked", value: "BRANCH_B"}]
								},
								{
									kind: "else",
									ops: [{type: "setVar", scope: "temp", key: "picked", value: "BRANCH_E"}]
								}
							]
						},
						{type: "print", message: "picked={{picked}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /picked=BRANCH_B/.test(l)), JSON.stringify(r.logs));
			assert.ok(!r.logs.some((l) => /BRANCH_A/.test(l) || /BRANCH_E/.test(l)), JSON.stringify(r.logs));
		} finally {
			await close();
		}
	});

	it("inner skipRest does not skip ops after the ifBlock", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{
							type: "ifBlock",
							branches: [
								{
									kind: "if",
									cond: {join: "and", items: []},
									ops: [
										{type: "if", source: "url", op: "contains", value: "/", then: "skipRest"},
										{type: "setVar", scope: "temp", key: "inner", value: "INNER"}
									]
								}
							]
						},
						{type: "print", message: "AFTER_BLOCK inner={{inner}}"}
					]
				})
			);
			assert.ok(r.logs.some((l) => /跳过后续/.test(l)));
			assert.ok(r.logs.some((l) => /AFTER_BLOCK/.test(l)), JSON.stringify(r.logs));
			assert.ok(!r.logs.some((l) => /inner=INNER/.test(l)));
		} finally {
			await close();
		}
	});

	it("fail inside ifBlock aborts the rest of the send", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					postOps: [
						{
							type: "ifBlock",
							branches: [
								{
									kind: "if",
									cond: {source: "status", op: "eq", value: "200"},
									ops: [{type: "if", source: "status", op: "eq", value: "200", then: "fail"}]
								}
							]
						},
						{type: "print", message: "AFTER_FAIL"}
					]
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.tests.some((t) => !t.passed && /判断/.test(t.name)));
			assert.ok(!r.logs.some((l) => /AFTER_FAIL/.test(l)));
		} finally {
			await close();
		}
	});

	it("when with AND/OR skips only that step", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{type: "setVar", scope: "temp", key: "a", value: "1"},
						{type: "setVar", scope: "temp", key: "b", value: "2"},
						{
							type: "print",
							message: "SKIPPED",
							when: {
								join: "and",
								items: [
									{source: "var", key: "a", op: "eq", value: "1"},
									{source: "var", key: "b", op: "eq", value: "no"}
								]
							}
						},
						{
							type: "print",
							message: "RAN",
							when: {
								join: "or",
								items: [
									{source: "var", key: "a", op: "eq", value: "no"},
									{source: "var", key: "b", op: "eq", value: "2"}
								]
							}
						}
					]
				})
			);
			assert.ok(r.logs.some((l) => /跳过本步骤/.test(l)));
			assert.ok(r.logs.some((l) => /RAN/.test(l)));
			assert.ok(!r.logs.some((l) => /SKIPPED/.test(l)));
		} finally {
			await close();
		}
	});

	it("rejects extract inside ifBlock", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1/",
						preOps: [
							{
								type: "ifBlock",
								branches: [
									{
										kind: "if",
										cond: {join: "and", items: []},
										ops: [
											{
												type: "extract",
												source: "body",
												expr: "jsonpath",
												path: "$.x",
												varKey: "x"
											}
										]
									}
								]
							}
						]
					})
				),
			(err: unknown) => {
				assert.equal((err as {statusCode: number}).statusCode, 400);
				assert.match((err as Error).message, /判断块/);
				return true;
			}
		);
	});

	it("runs print inside ifBlock", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{
							type: "ifBlock",
							branches: [
								{
									kind: "if",
									cond: {join: "and", items: []},
									ops: [{type: "print", message: "IN_BLOCK"}]
								}
							]
						}
					]
				})
			);
			assert.ok(r.logs.some((l) => /IN_BLOCK/.test(l)), JSON.stringify(r.logs));
		} finally {
			await close();
		}
	});

	it("runs script inside ifBlock", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preOps: [
						{
							type: "ifBlock",
							branches: [
								{
									kind: "if",
									cond: {join: "and", items: []},
									ops: [{type: "script", code: 'pm.console.log("IN_BLOCK_SCRIPT")'}]
								}
							]
						}
					]
				})
			);
			assert.ok(r.logs.some((l) => /IN_BLOCK_SCRIPT/.test(l)), JSON.stringify(r.logs));
		} finally {
			await close();
		}
	});

	it("errors when ifBlock nesting exceeds 50", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1/",
						preOps: [nestIfBlocks(51, [{type: "setVar", scope: "temp", key: "deep", value: "1"}])]
					})
				),
			(err: unknown) => {
				assert.equal((err as {statusCode: number}).statusCode, 400);
				assert.match((err as Error).message, /嵌套过深/);
				return true;
			}
		);
	});

	it("does not put query remark or bodyExample on the wire", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					query: [{key: "q", value: "1", enabled: true, remark: "secret-note"}],
					bodyMode: "json",
					bodyText: '{"a":1}'
				})
			);
			assert.equal(r.status, 200);
			assert.match(r.actualRequest.url, /[?&]q=1/);
			assert.ok(!r.actualRequest.url.includes("secret-note"));
			assert.equal(r.actualRequest.body, '{"a":1}');
			assert.ok(!JSON.stringify(r.actualRequest).includes("bodyExample"));
		} finally {
			await close();
		}
	});
});
