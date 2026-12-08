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
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-send-"));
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

describe("httpClientSend", () => {
	it("reevaluates location after variable substitution and redirects", async (t) => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		const {putCollectionVar} = await import("../src/utils/httpClientStore.js");
		putCollectionVar({collectionId: colId, key: "host", value: "localhost", isSecret: false});
		const requests: string[] = [];
		t.mock.method(globalThis, "fetch", async (url: URL) => {
			requests.push(url.hostname);
			return new Response(null, {status: 302, headers: {location: "http://localhost/private"}});
		});
		for (const url of ["http://{{host}}/", "http://192.168.1.20/redirect"]) {
			await assert.rejects(() => sendHttp(base({url, networkAccess: "deny-loopback"})),
				{statusCode: 403, message: "当前客户端无法通过服务端访问回环地址"});
		}
		assert.deepEqual(requests, ["192.168.1.20"]);
	});

	it("identifies the header and Unicode position without exposing its value", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({
				url: "http://127.0.0.1:1/",
				headers: [{key: "X-Token", value: "a".repeat(37) + "失败"}]
			})),
			(e: Error & {statusCode?: number}) => {
				assert.equal(e.statusCode, 400);
				assert.match(e.message, /X-Token/);
				assert.match(e.message, /38/);
				assert.match(e.message, /失|U\+5931/);
				assert.equal(e.message.includes("a".repeat(37)), false);
				return true;
			}
		);
	});

	it("validates header values after variable interpolation", async () => {
		const {putCollectionVar} = await import("../src/utils/httpClientStore.js");
		putCollectionVar({collectionId: colId, key: "token", value: "失败", isSecret: false});
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: "http://127.0.0.1:1/", headers: [{key: "X-Token", value: "{{token}}"}]})),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /X-Token/.test(e.message)
		);
	});

	it("identifies invalid bearer tokens as an authorization header error", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: "http://127.0.0.1:1/", authMode: "bearer", auth: {token: "失败"}})),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /authorization/.test(e.message)
		);
	});

	it("identifies invalid automatic cookies as a cookie header error", async () => {
		const {createEnvironment, setEnvironmentCookieAuto} = await import("../src/utils/httpClientStore.js");
		const {createCookie} = await import("../src/utils/httpClientCookie.js");
		const env = createEnvironment("test");
		setEnvironmentCookieAuto(env.id, true);
		createCookie(env.id, {name: "session", value: "失败", domain: "127.0.0.1", path: "/"});
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: "http://127.0.0.1:1/", environmentId: env.id})),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /cookie/.test(e.message)
		);
	});

	it("reports malformed header names and values as input errors", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		for (const header of [
			{key: "中文", value: "ok"},
			{key: "Bad Name", value: "ok"},
			{key: "X-Token", value: "private-token\ninvalid"},
			{key: "X-Token", value: "private-token\u0001invalid"},
			{key: "X-Token", value: "private-token\u007finvalid"}
		]) {
			await assert.rejects(
				() => sendHttp(base({url: "http://127.0.0.1:1/", headers: [header]})),
				(e: Error & {statusCode?: number}) => {
					assert.equal(e.statusCode, 400);
					assert.match(e.message, /请求头/);
					assert.equal(e.message.includes("private-token"), false);
					return true;
				}
			);
		}
	});

	it("sends Chinese URL params and JSON body with valid headers unchanged", async () => {
		const {port, close} = await listen(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			res.end(JSON.stringify({url: req.url, token: req.headers["x-token"], body: Buffer.concat(chunks).toString("utf8")}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(base({
				url: `http://127.0.0.1:${port}/中文`,
				method: "POST",
				query: [{key: "搜索", value: "失败"}],
				headers: [{key: "X-Token", value: "valid-token"}, {key: "Disabled", value: "失败", enabled: false}],
				bodyMode: "json",
				bodyText: '{"message":"失败"}'
			}));
			assert.equal(r.status, 200);
			const echoed = JSON.parse(r.body);
			assert.equal(echoed.token, "valid-token");
			assert.equal(echoed.body, '{"message":"失败"}');
			const url = new URL(echoed.url, "http://localhost");
			assert.equal(decodeURIComponent(url.pathname), "/中文");
			assert.equal(url.searchParams.get("搜索"), "失败");
		} finally {
			await close();
		}
	});

	it("GET json from local server", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(201, {"content-type": "application/json"});
			res.end(JSON.stringify({ok: true}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(base({url: `http://127.0.0.1:${port}/hi`, method: "GET"}));
			assert.equal(r.status, 201);
			assert.match(r.body, /ok/);
			assert.equal(r.truncated, false);
			assert.deepEqual(r.tests, []);
			assert.deepEqual(r.logs, []);
			assert.ok(r.durationMs >= 0);
		} finally {
			await close();
		}
	});

	it("rejects file protocol", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(() => sendHttp(base({url: "file:///etc/passwd"})), /file/);
	});

	it("rejects data protocol", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(() => sendHttp(base({url: "data:text/plain,hi"})), /data/);
	});

	it("rejects javascript protocol", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(() => sendHttp(base({url: "javascript:alert(1)"})), /javascript/);
	});

	it("rejects multipart file larger than 1GB with 400", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1:1/",
						method: "POST",
						bodyMode: "multipart",
						formItems: [{id: "f1", key: "f", value: "", enabled: true, kind: "file"}],
						files: [
							{
								formItemId: "f1",
								filename: "big.bin",
								bytes: {length: 1024 * 1024 * 1024 + 1} as Buffer,
								contentType: "application/octet-stream"
							}
						]
					})
				),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /1GB|请求体/.test(e.message)
		);
	});

	it("replaces path placeholders and sends query from the table", async () => {
		const {port, close} = await listen((req, res) => {
			res.writeHead(200);
			res.end(req.url ?? "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/oa/{id}`,
					path: [{key: "id", value: "9", enabled: true}],
					query: [{key: "x", value: "1", enabled: true}]
				})
			);
			assert.equal(r.body, "/oa/9?x=1");
			assert.match(r.actualRequest.url, /\/oa\/9\?x=1$/);
		} finally {
			await close();
		}
	});

	it("rejects send when a path param is blank", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1:1/oa/{id}",
						path: [{key: "id", value: "  ", enabled: true}]
					})
				),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "路径参数 id 未填写"
		);
	});

	it("strips leftover URL query and sends only the query table", async () => {
		const {port, close} = await listen((req, res) => {
			res.writeHead(200);
			res.end(req.url ?? "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/oa/{id}?a=1`,
					path: [{key: "id", value: "9", enabled: true}],
					query: [{key: "x", value: "2", enabled: true}]
				})
			);
			assert.equal(r.body, "/oa/9?x=2");
			const sent = new URL(r.actualRequest.url);
			assert.equal(sent.searchParams.get("x"), "2");
			assert.equal(sent.searchParams.has("a"), false);
			assert.match(sent.pathname, /\/oa\/9$/);
		} finally {
			await close();
		}
	});

	it("sendSnapshot urlencoded posts fields parsed from the logged body", async () => {
		let received = "";
		let contentType = "";
		const {port, close} = await listen((req, res) => {
			contentType = String(req.headers["content-type"] ?? "");
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				received = Buffer.concat(chunks).toString("utf8");
				res.end("ok");
			});
		});
		try {
			const {sendSnapshot} = await import("../src/utils/httpClientSend.js");
			await sendSnapshot(
				{
					collectionId: colId,
					method: "POST",
					url: `http://127.0.0.1:${port}/form`,
					headers: {"content-type": "application/x-www-form-urlencoded"},
					body: "a=1&b=2",
					bodyMode: "urlencoded"
				},
				null
			);
			const params = new URLSearchParams(received);
			assert.equal(params.get("a"), "1");
			assert.equal(params.get("b"), "2");
			assert.match(contentType, /application\/x-www-form-urlencoded/i);
		} finally {
			await close();
		}
	});

	it("multipart uses form item key not the filename", async () => {
		const {port, close} = await listen(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			res.writeHead(200);
			res.end(Buffer.concat(chunks).toString("utf8"));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/upload`,
					method: "POST",
					bodyMode: "multipart",
					formItems: [{id: "f1", key: "file", value: "", enabled: true, kind: "file"}],
					files: [
						{
							formItemId: "f1",
							filename: "photo.jpg",
							bytes: Buffer.from("abc"),
							contentType: "image/jpeg"
						}
					]
				})
			);
			assert.match(r.body, /name="file"/);
			assert.match(r.body, /filename="photo.jpg"/);
			assert.equal(/\bname="photo\.jpg"/.test(r.body), false);
		} finally {
			await close();
		}
	});

	it("rejects multipart file row without bytes", async () => {
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() =>
				sendHttp(
					base({
						url: "http://127.0.0.1:9/x",
						method: "POST",
						bodyMode: "multipart",
						formItems: [{id: "f1", key: "file", value: "", enabled: true, kind: "file"}]
					})
				),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "form-data 字段 file 未选择文件"
		);
	});

	it("POST json body arrives as-is", async () => {
		let received = "";
		let contentType = "";
		const {port, close} = await listen((req, res) => {
			contentType = String(req.headers["content-type"] ?? "");
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				received = Buffer.concat(chunks).toString("utf8");
				res.end("ok");
			});
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/`,
					method: "POST",
					bodyMode: "json",
					bodyText: '{"n":1}'
				})
			);
			assert.equal(received, '{"n":1}');
			assert.match(contentType, /application\/json/i);
		} finally {
			await close();
		}
	});

	it("returns actual request after interpolation, query, auth and auto content-type", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => res.end("ok"));
		try {
			s.putCollectionVar({
				collectionId: colId,
				key: "sku",
				value: "abc",
				isSecret: false
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/product`,
					method: "POST",
					query: [{key: "id", value: "{{sku}}", enabled: true}],
					headers: [{key: "X-Debug", value: "{{sku}}", enabled: true}],
					authMode: "bearer",
					auth: {token: "tok-{{sku}}"},
					bodyMode: "json",
					bodyText: '["{{sku}}"]'
				})
			);
			assert.equal(r.actualRequest.method, "POST");
			assert.equal(r.actualRequest.url, `http://127.0.0.1:${port}/product?id=abc`);
			assert.match(r.actualRequest.headers["content-type"] ?? "", /application\/json/i);
			assert.equal(r.actualRequest.headers["x-debug"], "abc");
			assert.equal(r.actualRequest.headers.authorization, "Bearer tok-abc");
			assert.equal(r.actualRequest.body, '["abc"]');
		} finally {
			await close();
		}
	});

	it("GET json body is submitted with content-type", async () => {
		let received = "";
		let contentType = "";
		let method = "";
		const {port, close} = await listen((req, res) => {
			method = String(req.method);
			contentType = String(req.headers["content-type"] ?? "");
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				received = Buffer.concat(chunks).toString("utf8");
				res.end("ok");
			});
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/product`,
					method: "GET",
					bodyMode: "json",
					bodyText: '["id"]'
				})
			);
			assert.equal(method, "GET");
			assert.equal(received, '["id"]');
			assert.match(contentType, /application\/json/i);
			assert.equal(r.actualRequest.method, "GET");
			assert.equal(r.actualRequest.body, '["id"]');
			assert.match(r.actualRequest.headers["content-type"] ?? "", /application\/json/i);
		} finally {
			await close();
		}
	});

	it("does not truncate a 10MB response", async () => {
		const payload = "a".repeat(10 * 1024 * 1024 + 1);
		const {port, close} = await listen((_req, res) => {
			res.end(payload);
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(base({url: `http://127.0.0.1:${port}/big`}));
			assert.equal(r.truncated, false);
			assert.equal(r.body.length, payload.length);
		} finally {
			await close();
		}
	});

	it("interpolates url from collection vars", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const {port, close} = await listen((_req, res) => {
			res.writeHead(201);
			res.end(JSON.stringify({ok: true}));
		});
		try {
			s.putCollectionVar({
				collectionId: colId,
				key: "baseUrl",
				value: `http://127.0.0.1:${port}`,
				isSecret: false
			});
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(base({url: "{{baseUrl}}/hi"}));
			assert.equal(r.status, 201);
			assert.match(r.body, /ok/);
		} finally {
			await close();
		}
	});

	it("rejects send without environment when collection var references an env var", async () => {
		const s = await import("../src/utils/httpClientStore.js");
		const env = s.createEnvironment("test");
		s.putEnvVar({environmentId: env.id, key: "oaBaseUrl", value: "https://oa.example"});
		s.putCollectionVar({
			collectionId: colId,
			key: "baseUrl",
			value: "{{oaBaseUrl}}",
			isSecret: false
		});
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: "{{baseUrl}}/hi", environmentId: null})),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /未选择环境/.test(e.message) && /oaBaseUrl/.test(e.message)
		);
	});

	it("aborts in-flight request when signal aborts", async () => {
		const {port, close} = await listen((_req) => {
			/* hang */
		});
		try {
			const ac = new AbortController();
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const pending = sendHttp(
				base({url: `http://127.0.0.1:${port}/hang`, signal: ac.signal})
			);
			ac.abort();
			await assert.rejects(
				pending,
				(e: Error & {statusCode?: number}) => e.statusCode === 499 && /终止/.test(e.message)
			);
		} finally {
			await close();
		}
	});

	it("network failure throws 502", async () => {
		const {port, close} = await listen((_req, res) => res.end("x"));
		await close();
		const {sendHttp} = await import("../src/utils/httpClientSend.js");
		await assert.rejects(
			() => sendHttp(base({url: `http://127.0.0.1:${port}/`, timeoutMs: 1000})),
			(e: Error & {statusCode?: number}) => e.statusCode === 502 && e.message.length > 0
		);
	});

	it("follows 302 Location", async () => {
		const {port, close} = await listen((req, res) => {
			if (req.url === "/go") {
				res.writeHead(302, {Location: "/hi"});
				res.end();
				return;
			}
			res.writeHead(201, {"content-type": "application/json"});
			res.end(JSON.stringify({ok: true}));
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(base({url: `http://127.0.0.1:${port}/go`}));
			assert.equal(r.status, 201);
			assert.match(r.body, /ok/);
		} finally {
			await close();
		}
	});

	it("expands Mock.js in body then substitutes vars", async () => {
		let seen = "";
		const {port, close} = await listen(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			seen = Buffer.concat(chunks).toString("utf8");
			res.writeHead(200);
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const {createEnvironment, putEnvVar} = await import("../src/utils/httpClientStore.js");
			const env = createEnvironment("e");
			putEnvVar({environmentId: env.id, key: "token", value: "secret"});
			await sendHttp(
				base({
					environmentId: env.id,
					url: `http://127.0.0.1:${port}/`,
					method: "POST",
					bodyMode: "json",
					bodyText: '{"token":"{{token}}","n":"@cname"}'
				})
			);
			const parsed = JSON.parse(seen) as {token: string; n: string};
			assert.equal(parsed.token, "secret");
			assert.notEqual(parsed.n, "@cname");
		} finally {
			await close();
		}
	});
});
