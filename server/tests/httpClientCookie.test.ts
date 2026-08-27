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
});
