import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-http-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
});

afterEach(async () => {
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

describe("httpClientLoadtestHttp", () => {
	it("follows 302 then 200 and does not append send logs", async () => {
		const {port, close} = await listen((req, res) => {
			if (req.url === "/go") {
				res.writeHead(302, {Location: "/hi"});
				res.end();
				return;
			}
			res.writeHead(200, {"content-type": "text/plain"});
			res.end("ok");
		});
		try {
			const {createKeepAliveDispatcher, executeLiteHttp} = await import(
				"../src/utils/httpClientLoadtestHttp.js"
			);
			const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
			const {listSendLogs} = await import("../src/utils/httpClientStore.js");
			const dispatcher = createKeepAliveDispatcher(4);
			try {
				const r = await executeLiteHttp({
					url: `http://127.0.0.1:${port}/go`,
					method: "GET",
					headers: new Headers(),
					body: undefined,
					timeoutMs: 5000,
					dispatch: dispatcher.dispatch,
					cookies: MemoryCookieJar.fromEnvironment(null)
				});
				assert.equal(r.status, 200);
				assert.deepEqual(listSendLogs(), []);
			} finally {
				dispatcher.close();
			}
		} finally {
			await close();
		}
	});

	it("returns 204 without throw when server responds with no body", async () => {
		const {port, close} = await listen((_req, res) => {
			res.writeHead(204);
			res.end();
		});
		try {
			const {createKeepAliveDispatcher, executeLiteHttp} = await import(
				"../src/utils/httpClientLoadtestHttp.js"
			);
			const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
			const dispatcher = createKeepAliveDispatcher(4);
			try {
				const r = await executeLiteHttp({
					url: `http://127.0.0.1:${port}/`,
					method: "GET",
					headers: new Headers(),
					body: undefined,
					timeoutMs: 5000,
					dispatch: dispatcher.dispatch,
					cookies: MemoryCookieJar.fromEnvironment(null)
				});
				assert.equal(r.status, 204);
				assert.equal(r.body, "");
			} finally {
				dispatcher.close();
			}
		} finally {
			await close();
		}
	});

	it("two sequential GETs both return 200", async () => {
		let hits = 0;
		const {port, close} = await listen((_req, res) => {
			hits += 1;
			res.writeHead(200);
			res.end(String(hits));
		});
		try {
			const {createKeepAliveDispatcher, executeLiteHttp} = await import(
				"../src/utils/httpClientLoadtestHttp.js"
			);
			const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
			const dispatcher = createKeepAliveDispatcher(4);
			try {
				const cookies = MemoryCookieJar.fromEnvironment(null);
				const a = await executeLiteHttp({
					url: `http://127.0.0.1:${port}/`,
					method: "GET",
					headers: new Headers(),
					body: undefined,
					timeoutMs: 5000,
					dispatch: dispatcher.dispatch,
					cookies
				});
				const b = await executeLiteHttp({
					url: `http://127.0.0.1:${port}/`,
					method: "GET",
					headers: new Headers(),
					body: undefined,
					timeoutMs: 5000,
					dispatch: dispatcher.dispatch,
					cookies
				});
				assert.equal(a.status, 200);
				assert.equal(b.status, 200);
			} finally {
				dispatcher.close();
			}
		} finally {
			await close();
		}
	});

	it("aborts a hung request via AbortController timeout", async () => {
		const {port, close} = await listen(() => {
			/* never respond */
		});
		try {
			const {createKeepAliveDispatcher, executeLiteHttp} = await import(
				"../src/utils/httpClientLoadtestHttp.js"
			);
			const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
			const dispatcher = createKeepAliveDispatcher(2);
			try {
				await assert.rejects(
					() =>
						executeLiteHttp({
							url: `http://127.0.0.1:${port}/`,
							method: "GET",
							headers: new Headers(),
							body: undefined,
							timeoutMs: 80,
							dispatch: dispatcher.dispatch,
							cookies: MemoryCookieJar.fromEnvironment(null)
						}),
					(e: Error) => e.name === "AbortError" || e.name === "TimeoutError"
				);
			} finally {
				dispatcher.close();
			}
		} finally {
			await close();
		}
	});
});
