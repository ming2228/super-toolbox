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
let envId: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-cookie-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	const s = await import("../src/utils/httpClientStore.js");
	ensureVaultDb();
	colId = s.createCollection("shop").id;
	envId = s.createEnvironment("dev").id;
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
		environmentId: envId,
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

describe("httpClientCookie", () => {
	it("stores set-cookie and sends it on the next request", async () => {
		let n = 0;
		const {port, close} = await listen((req, res) => {
			n += 1;
			if (n === 1) {
				res.setHeader("Set-Cookie", "sid=abc; Path=/");
				res.end("1");
				return;
			}
			res.end(req.headers.cookie || "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			await sendHttp(base({url: `http://127.0.0.1:${port}/`}));
			const r2 = await sendHttp(base({url: `http://127.0.0.1:${port}/`}));
			assert.match(r2.body, /sid=abc/);
		} finally {
			await close();
		}
	});

	it("does not apply stored cookies when cookie_auto is 0", async () => {
		const {storeSetCookie, applyStoredCookies} = await import("../src/utils/httpClientCookie.js");
		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const url = "http://127.0.0.1/";
		storeSetCookie(envId, url, ["sid=abc; Path=/"]);
		const on = applyStoredCookies(envId, url, new Headers());
		assert.equal(on.get("cookie"), "sid=abc");
		getVaultDb()
			.prepare(`UPDATE http_environment SET cookie_auto = 0 WHERE id = ?`)
			.run(envId);
		const off = applyStoredCookies(envId, url, new Headers());
		assert.equal(off.get("cookie"), null);
	});

	it("clearCookies stops sending stored cookies", async () => {
		let n = 0;
		const {port, close} = await listen((req, res) => {
			n += 1;
			if (n === 1) {
				res.setHeader("Set-Cookie", "sid=abc; Path=/");
				res.end("1");
				return;
			}
			res.end(req.headers.cookie || "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const {clearCookies} = await import("../src/utils/httpClientCookie.js");
			await sendHttp(base({url: `http://127.0.0.1:${port}/`}));
			clearCookies(envId);
			const r2 = await sendHttp(base({url: `http://127.0.0.1:${port}/`}));
			assert.equal(r2.body, "");
		} finally {
			await close();
		}
	});

	it("drops Cookie and Authorization when redirect host changes and stores Set-Cookie per hop", async () => {
		const hopA: {cookie?: string; authorization?: string} = {};
		const hopB: {cookie?: string; authorization?: string} = {};
		const {port: portB, close: closeB} = await listen((req, res) => {
			if (req.url === "/next") {
				hopB.cookie = req.headers.cookie;
				hopB.authorization = req.headers.authorization;
				res.setHeader("Set-Cookie", "b=2; Path=/");
				res.end("ok");
				return;
			}
			res.end(req.headers.cookie || "");
		});
		const {port: portA, close: closeA} = await listen((req, res) => {
			if (req.url === "/go") {
				hopA.cookie = req.headers.cookie;
				hopA.authorization = req.headers.authorization;
				res.setHeader("Set-Cookie", "a=1; Path=/");
				res.writeHead(302, {Location: `http://localhost:${portB}/next`});
				res.end();
				return;
			}
			res.end(req.headers.cookie || "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${portA}/go`,
					headers: [{key: "Cookie", value: "user=orig", enabled: true}],
					authMode: "bearer",
					auth: {token: "secret-token"}
				})
			);
			assert.equal(r.status, 200);
			assert.match(hopA.cookie ?? "", /user=orig/);
			assert.equal(hopA.authorization, "Bearer secret-token");
			assert.ok(!hopB.cookie, "cross-host hop must not forward Cookie");
			assert.equal(hopB.authorization, undefined);

			const storedA = await sendHttp(base({url: `http://127.0.0.1:${portA}/again`}));
			assert.match(storedA.body, /a=1/);
			const storedB = await sendHttp(base({url: `http://localhost:${portB}/check`}));
			assert.match(storedB.body, /b=2/);
		} finally {
			await closeA();
			await closeB();
		}
	});

	it("keeps Cookie and Authorization on same-host redirect", async () => {
		const hops: {url?: string; cookie?: string; authorization?: string}[] = [];
		const {port, close} = await listen((req, res) => {
			hops.push({
				url: req.url,
				cookie: req.headers.cookie,
				authorization: req.headers.authorization
			});
			if (req.url === "/go") {
				res.setHeader("Set-Cookie", "sid=abc; Path=/");
				res.writeHead(302, {Location: "/hi"});
				res.end();
				return;
			}
			res.end(req.headers.cookie || "");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const r = await sendHttp(
				base({
					url: `http://127.0.0.1:${port}/go`,
					headers: [{key: "Cookie", value: "user=orig", enabled: true}],
					authMode: "bearer",
					auth: {token: "keep-me"}
				})
			);
			assert.equal(hops.length, 2);
			assert.equal(hops[0].authorization, "Bearer keep-me");
			assert.equal(hops[1].authorization, "Bearer keep-me");
			assert.match(hops[0].cookie ?? "", /user=orig/);
			assert.match(hops[1].cookie ?? "", /user=orig/);
			assert.match(r.body, /user=orig/);
		} finally {
			await close();
		}
	});

	it("caps send logs at 100 after 101 sends", async () => {
		const {port, close} = await listen((_req, res) => {
			res.end("ok");
		});
		try {
			const {sendHttp} = await import("../src/utils/httpClientSend.js");
			const {listSendLogs} = await import("../src/utils/httpClientStore.js");
			const url = `http://127.0.0.1:${port}/`;
			for (let i = 0; i < 101; i++) {
				await sendHttp(base({url}));
			}
			assert.equal(listSendLogs().length, 100);
		} finally {
			await close();
		}
	});

	it("sendSnapshot does not double-apply stored Cookie from log snapshot", async () => {
		const cookies: string[] = [];
		const {port, close} = await listen((req, res) => {
			cookies.push(req.headers.cookie || "");
			if (cookies.length === 1) {
				res.setHeader("Set-Cookie", "sid=abc; Path=/");
				res.end("1");
				return;
			}
			res.end(req.headers.cookie || "");
		});
		try {
			const {sendHttp, sendSnapshot} = await import("../src/utils/httpClientSend.js");
			const {listSendLogs} = await import("../src/utils/httpClientStore.js");
			const url = `http://127.0.0.1:${port}/`;
			await sendHttp(base({url}));
			await sendHttp(base({url}));
			assert.equal(cookies[1], "sid=abc");

			const logs = listSendLogs();
			const second = logs.find((l) => l.snapshot?.headers && Object.keys(l.snapshot.headers).some((k) => k.toLowerCase() === "cookie"));
			assert.ok(second?.snapshot);
			const cookieFromSnap = Object.entries(second.snapshot.headers).find(([k]) => k.toLowerCase() === "cookie")?.[1];
			assert.equal(cookieFromSnap, "sid=abc");

			await sendSnapshot(second.snapshot, envId);
			assert.equal(cookies[2], "sid=abc");
		} finally {
			await close();
		}
	});

	it("lists creates updates and deletes a cookie", async () => {
		const {listCookies, createCookie, updateCookie, deleteCookie} = await import(
			"../src/utils/httpClientCookie.js"
		);
		assert.deepEqual(listCookies(envId), []);
		const row = createCookie(envId, {
			name: "sid",
			value: "a",
			domain: "127.0.0.1",
			path: "/"
		});
		assert.equal(listCookies(envId).length, 1);
		const updated = updateCookie(row.id, {
			name: "sid",
			value: "b",
			domain: "127.0.0.1",
			path: "/api"
		});
		assert.equal(updated.value, "b");
		assert.equal(updated.path, "/api");
		deleteCookie(envId, row.id);
		assert.equal(listCookies(envId).length, 0);
	});
});
