import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";
import type {HttpSendInput} from "../src/utils/httpClientSend.js";

let tmp: string;
let colId: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-script-"));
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
		timeoutMs: 5000,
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

describe("httpClientScript", () => {
	it("pre script can change url via environment set", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("pong");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: "{{u}}/ping",
					preScript: `pm.environment.set("u", "http://127.0.0.1:${port}")`
				})
			);
			assert.equal(r.status, 200);
		} finally {
			await close();
		}
	});

	it("post failed test still returns http 200", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					postScript: `pm.test("x", () => { throw new Error("no"); })`
				})
			);
			assert.equal(r.status, 200);
			assert.equal(r.tests[0].passed, false);
		} finally {
			await close();
		}
	});

	it("rejects require in sandbox", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: "http://127.0.0.1:1/", preScript: `require("fs")`})),
			/require|fs|不允许|失败/
		);
	});

	it("pre script error does not fetch and is 400", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await assert.rejects(
				() =>
					sendHttp(
						base({
							url: `http://127.0.0.1:${port}/`,
							preScript: `throw new Error("boom")`
						})
					),
				(e: Error & {statusCode?: number}) =>
					e.statusCode === 400 && /boom|脚本|失败/.test(e.message)
			);
			assert.equal(hits, 0);
		} finally {
			await close();
		}
	});

	it("pre console.log is returned in logs", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preScript: `pm.console.log("hello", 1)`
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.logs.some((line) => /hello/.test(line)));
		} finally {
			await close();
		}
	});

	it("pre script can change request headers", async () => {
		let got = "";
		const {port, close} = await listen((req, res) => {
			got = String(req.headers["x-token"] ?? "");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preScript: `pm.request.headers["x-token"] = "abc"`
				})
			);
			assert.equal(r.status, 200);
			assert.equal(got, "abc");
		} finally {
			await close();
		}
	});

	it("writes back existing env var after script set", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("dev");
		s.putEnvVar({environmentId: env.id, key: "token", value: "old", isSecret: false});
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
					postScript: `pm.environment.set("token", "new")`
				})
			);
			const listed = s.listEnvVars(env.id);
			assert.equal(listed.find((v) => v.key === "token")?.value, "new");
		} finally {
			await close();
		}
	});

	it("does not persist new env keys created by script", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("dev");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: "{{brandNew}}/",
					environmentId: env.id,
					preScript: `pm.environment.set("brandNew", "http://127.0.0.1:${port}")`
				})
			);
			assert.equal(r.status, 200);
			const listed = s.listEnvVars(env.id);
			assert.equal(
				listed.find((v) => v.key === "brandNew"),
				undefined
			);
		} finally {
			await close();
		}
	});

	it("runHttpScript captures post tests and response json", async () => {
		const {runHttpScript} = await import("../src/utils/httpClientScript.js");
		const r = await runHttpScript("post", `pm.test("ok", () => { if (pm.response.json().n !== 1) throw new Error("n"); })`, {
			vars: {},
			url: "http://127.0.0.1/x",
			headers: {},
			method: "GET",
			response: {status: 200, body: '{"n":1}'}
		});
		assert.equal(r.tests.length, 1);
		assert.equal(r.tests[0].passed, true);
	});

	it("runHttpScript times out after 3s", async () => {
		const {runHttpScript} = await import("../src/utils/httpClientScript.js");
		await assert.rejects(
			() =>
				runHttpScript("pre", "while (true) {}", {
					vars: {},
					url: "http://127.0.0.1/x",
					headers: {},
					method: "GET"
				}),
			/timed out|timeout|失败/i
		);
	});

	it("pre script can await", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					preScript: `await new Promise((r) => setTimeout(r, 10)); pm.console.log("after")`
				})
			);
			assert.equal(r.status, 200);
			assert.ok(r.logs.some((line) => /after/.test(line)));
		} finally {
			await close();
		}
	});
});
