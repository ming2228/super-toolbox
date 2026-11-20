import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";
import type {HttpSendInput} from "../src/utils/httpClientSend.js";
import {createHash} from "node:crypto";
import {markJsonVariables} from "../../shared/httpClientLoopValues.js";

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
	it("sends the exact JSON signed by the script, including late variables and one-time mock values", async () => {
		const {port, close} = await listen(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({body, headers: req.headers}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const result = await sendHttp(base({
				url: `http://127.0.0.1:${port}/fixture`, method: "POST", bodyMode: "json",
				bodyText: '{ "id": "{{late}}", "nonce": "@guid" }',
				headers: [{key: "x-sign", value: "old", enabled: false}, {key: "x-legacy", value: "old"}],
				preOps: [{type: "script", code: `
					pm.environment.set("late", "ready");
					if (pm.request.body.mode !== "raw") throw new Error("wrong mode");
					const payload = JSON.parse(pm.request.body.raw);
					payload.literal = "@guid";
					pm.request.body.raw = JSON.stringify(payload);
					const crypto = require("crypto-js");
					const sign = crypto.SHA1("fixture:" + pm.request.body.raw).toString();
					let found = false;
					for (const head of pm.request.headers.all()) {
						if (head.key === "x-sign") { head.disabled = false; head.value = sign; found = true; }
					}
					if (!found) throw new Error("disabled header missing");
					pm.request.headers.add({key: "x-added", value: "yes"});
					pm.request.headers["x-legacy"] = "updated";
				`}, {type: "script", code: `
					if (pm.request.headers["x-added"] !== "yes") throw new Error("header write lost");
					if (JSON.parse(pm.request.body.raw).literal !== "@guid") throw new Error("body rendered twice");
				`}],
				postScript: 'pm.test("actual body", () => { if (pm.request.body.raw !== pm.response.json().body) throw new Error("body mismatch"); });'
			}));
			const echoed = JSON.parse(result.body);
			const payload = JSON.parse(echoed.body);
			assert.equal(payload.id, "ready");
			assert.notEqual(payload.nonce, "@guid");
			assert.equal(payload.literal, "@guid");
			assert.equal(echoed.headers["x-sign"], createHash("sha1").update("fixture:" + echoed.body).digest("hex"));
			assert.equal(echoed.headers["x-added"], "yes");
			assert.equal(echoed.headers["x-legacy"], "updated");
			assert.equal(echoed.headers.all, undefined);
			assert.equal(echoed.headers.add, undefined);
			assert.equal(result.actualRequest.body, echoed.body);
			assert.deepEqual(result.tests.map(t => t.passed), [true]);
		} finally { await close(); }
	});

	it("supports SHA1's default hex result and keeps arbitrary require unavailable", async () => {
		const {runHttpScript} = await import("../src/utils/httpClientScript.js");
		const ctx = {vars: {}, url: "http://example.invalid", headers: {}, method: "GET"};
		const result = await runHttpScript("pre", 'pm.environment.set("hash", require("crypto-js").SHA1("abc").toString());', ctx);
		assert.equal(result.vars.hash, "a9993e364706816aba3e25717850c26c9cd0d89d");
		await assert.rejects(() => runHttpScript("pre", 'require("node:fs")', ctx), /不支持|不允许/);
	});

	it("preserves dictionary header presence checks, deletion, and live HeaderList edits", async () => {
		const {runHttpScript} = await import("../src/utils/httpClientScript.js");
		const result = await runHttpScript("pre", `
			if (!("x-token" in pm.request.headers)) throw new Error("missing existing header");
			if (Object.prototype.hasOwnProperty.call(pm.request.headers, "absent")) throw new Error("false own header");
			if (!pm.request.headers.hasOwnProperty("x-token")) throw new Error("dictionary method missing");
			delete pm.request.headers["x-token"];
			if ("x-token" in pm.request.headers) throw new Error("delete failed");
			pm.request.headers.add({key:"x-new",value:"before"});
			const head = pm.request.headers.all().find(h => h.key === "x-new");
			head.key = "x-renamed";head.value = "after";
		`, {vars:{},url:"http://example.invalid",method:"GET",headers:{"x-token":"old"}});
		assert.deepEqual(result.headers, {"x-renamed":"after"});
	});

	it("writes urlencoded and multipart script edits to the outgoing body and preserves files", async () => {
		const {port, close} = await listen(async (req, res) => {
			let body = ""; for await (const chunk of req) body += chunk;
			res.end(JSON.stringify({body, contentType: req.headers["content-type"]}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			for (const bodyMode of ["urlencoded", "multipart"] as const) {
				const prop = bodyMode === "multipart" ? "formdata" : "urlencoded";
				const result = await sendHttp(base({
					url: `http://127.0.0.1:${port}/form`, method: "POST", bodyMode,
					formItems: [{id: "text", key: "name", value: "old", kind: "text"}, {id: "off", key: "off", value: "hidden", kind: "text", enabled: false},
						...(bodyMode === "multipart" ? [{id: "upload", key: "file", value: "", kind: "file" as const}] : [])],
					files: bodyMode === "multipart" ? [{formItemId: "upload", filename: "fixture.txt", bytes: Buffer.from("file-fixture"), contentType: "text/plain"}] : [],
					preScript: `
						if (pm.request.body.mode !== "${prop}") throw new Error("wrong mode");
						pm.request.body.${prop}[0].value = "changed";
						pm.request.body.${prop}.push({key: "added", value: "yes", type: "text"});
					`
				}));
				const echoed = JSON.parse(result.body);
				if (bodyMode === "urlencoded") assert.equal(echoed.body, "name=changed&added=yes");
				else {
					assert.match(echoed.body, /name="name"\r\n\r\nchanged/);
					assert.match(echoed.body, /name="added"\r\n\r\nyes/);
					assert.match(echoed.body, /filename="fixture.txt"/);
					assert.match(echoed.body, /file-fixture/);
					assert.doesNotMatch(echoed.body, /name="off"/);
				}
			}
		} finally { await close(); }
	});

	it("allows raw body replacement and provides a safe none mode", async () => {
		const {port, close} = await listen(async (req, res) => {
			let body = ""; for await (const chunk of req) body += chunk; res.end(body || "empty");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const result = await sendHttp(base({url: `http://127.0.0.1:${port}/`, method: "POST", bodyMode: "raw", bodyText: "original",
				preScript: 'pm.request.body.raw = "changed @guid";'}));
			assert.equal(result.body, "changed @guid");
			const none = await sendHttp(base({url: `http://127.0.0.1:${port}/`, preScript: 'if (pm.request.body.mode !== "none") throw new Error("mode");'}));
			assert.equal(none.body, "empty");
		} finally { await close(); }
	});

	it("HEAD still skips an unused body containing unavailable variables", async () => {
		const {port, close} = await listen((_req, res) => {res.end();});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const result = await sendHttp(base({url: `http://127.0.0.1:${port}/`, method: "HEAD", bodyMode: "json", bodyText: '{"unused":"{{missing}}"}'}));
			assert.equal(result.status, 200);assert.equal(result.actualRequest.body, "");
		} finally {await close();}
	});

	it("body reads preserve typed loop paths and JSON string escaping after script variable writes", async () => {
		const {port, close} = await listen(async (req, res) => {
			let body = "";for await (const chunk of req) body += chunk;res.end(body);
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const vars = {data: '{"users":[{"name":"Alice"}]}', i: "0", note: "old", index: "old"};
			markJsonVariables(vars, ["data", "i"]);
			const result = await sendHttp(base({url: `http://127.0.0.1:${port}/`, method: "POST", bodyMode: "json", runtimeVars: vars,
				bodyText: '{"name":"{{data.users[i].name}}","user":{{data.users[i]}},"note":"{{note}}","index":{{index}}}',
				preScript: 'pm.environment.set("note", \'a"b\'); pm.environment.set("index", "text"); if (pm.request.body.mode !== "raw") throw new Error("mode"); JSON.parse(pm.request.body.raw);'}));
			assert.equal(result.body, '{"name":"Alice","user":{"name":"Alice"},"note":"a\\"b","index":"text"}');
		} finally {await close();}
	});

	it("renders original form values once when scripts enable a field or complete its key", async () => {
		const {port, close} = await listen(async (req, res) => {
			let body="";for await(const chunk of req)body+=chunk;res.end(body);
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const result = await sendHttp(base({url:`http://127.0.0.1:${port}/`,method:"POST",bodyMode:"urlencoded",runtimeVars:{name:"Alice"},
				formItems:[{id:"off",key:"name",value:"{{name}}",kind:"text",enabled:false},{id:"blank",key:"",value:"{{name}}",kind:"text"},
					{id:"unused",key:"unused",value:"{{missing}}",kind:"text",enabled:false}],
				preOps:[{type:"script",code:'if(pm.request.body.mode !== "urlencoded") throw new Error("mode");'},
					{type:"script",code:'pm.request.body.urlencoded[0].disabled=false;pm.request.body.urlencoded[1].key="blank";pm.request.body.urlencoded.push({key:"literal",value:"@guid"});'}]}));
			assert.equal(result.body,"name=Alice&blank=Alice&literal=%40guid");
		} finally {await close();}
	});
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
