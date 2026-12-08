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
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-client-routes-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {stopAllHttpMocks} = await import("../src/utils/httpClientMock.js");
	await stopAllHttpMocks();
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

async function listenApp(app: Awaited<ReturnType<typeof buildApp>>): Promise<number> {
	await app.listen({port: 0, host: "127.0.0.1"});
	return (app.server.address() as AddressInfo).port;
}

describe("httpClient routes", () => {
	it("POST /collections creates an empty collection with 200", async () => {
		const app = await buildApp();
		const listed = await app.inject({method: "GET", url: "/httpClient/collections"});
		assert.equal(JSON.parse(listed.body).code, 200);
		assert.deepEqual(JSON.parse(listed.body).result, []);

		const created = await app.inject({
			method: "POST",
			url: "/httpClient/collections",
			payload: {name: "shop"}
		});
		const body = JSON.parse(created.body);
		assert.equal(body.code, 200);
		assert.equal(body.result.name, "shop");
		assert.ok(body.result.id);
		assert.equal(body.result.mockEnabled, false);

		await app.close();
	});

	it("POST /send hits a local test server after saving the request", async () => {
		const app = await buildApp();
		const {port, close} = await listen((_req, res) => {
			res.writeHead(201, {"content-type": "application/json"});
			res.end(JSON.stringify({ok: true}));
		});
		try {
			const col = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/collections",
						payload: {name: "shop"}
					})
				).body
			).result;
			const req = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/requests",
						payload: {
							collectionId: col.id,
							folderId: null,
							name: "ping",
							method: "GET",
							url: "http://example.invalid/"
						}
					})
				).body
			).result;

			const sent = await app.inject({
				method: "POST",
				url: "/httpClient/send",
				payload: {
					id: req.id,
					method: "GET",
					url: `http://127.0.0.1:${port}/hi`,
					query: [],
					headers: [],
					bodyMode: "none",
					bodyText: "",
					authMode: "none",
					auth: {},
					timeoutMs: 5000,
					environmentId: null
				}
			});
			const body = JSON.parse(sent.body);
			assert.equal(body.code, 200);
			assert.equal(body.result.status, 201);
			assert.match(body.result.body, /ok/);
			assert.equal(body.result.actualRequest.method, "GET");
			assert.match(body.result.actualRequest.url, /\/hi$/);

			const rejected = await app.inject({
				method: "POST", url: "/httpClient/send", remoteAddress: "198.51.100.7",
				headers: {"x-forwarded-for": "192.168.1.20"},
				payload: {id: req.id, url: `http://127.0.0.1:${port}/hi`}
			});
			assert.equal(rejected.json().code, 403);
			assert.match(rejected.json().message, /无法通过服务端访问回环地址/);

			const saved = JSON.parse(
				(await app.inject({method: "GET", url: `/httpClient/requests/${req.id}`})).body
			).result;
			assert.equal(saved.url, `http://127.0.0.1:${port}/hi`);
		} finally {
			await close();
			await app.close();
		}
	});

	it("restores the latest response for the exact request or case and keeps log listings lightweight", async () => {
		const app = await buildApp();
		const {port, close} = await listen((req, res) => {
			res.writeHead(202, {"x-fixture": "history"});
			res.end(req.url?.includes("large=") ? "汉".repeat(400_000) : req.url);
		});
		try {
			const store = await import("../src/utils/httpClientStore.js");
			const collection = store.createCollection("history");
			const url = `http://127.0.0.1:${port}/same`;
			const request = store.createRequest({collectionId: collection.id, name: "source", method: "GET", url});
			const unsent = store.createRequest({collectionId: collection.id, name: "unsent", method: "GET", url});
			const requestCase = store.createRequestCase({requestId: request.id, name: "instance"});
			const send = async (param: string, value: string, caseId?: string) => {
				const res = await app.inject({
					method: "POST",
					url: "/httpClient/send",
					payload: {id: request.id, caseId, query: [{key: param, value, enabled: true}]}
				});
				assert.equal(res.json().code, 200);
				return res.json().result;
			};
			const latest = async (requestId: string, caseId?: string) => {
				const query = new URLSearchParams({requestId});
				if (caseId) query.set("caseId", caseId);
				const res = await app.inject(`/httpClient/logs/latest?${query}`);
				assert.equal(res.json().code, 200);
				return res.json().result;
			};

			await send("value", "old");
			const caseResponse = await send("value", "instance", requestCase.id);
			const requestResponse = await send("value", "current");
			assert.deepEqual(await latest(request.id), requestResponse);
			assert.deepEqual(await latest(request.id, requestCase.id), caseResponse);
			assert.equal(await latest(unsent.id), null);
			assert.equal(await latest(unsent.id, requestCase.id), null);

			const large = await send("large", "1");
			assert.equal(large.truncated, false);
			const stored = await latest(request.id);
			assert.equal(stored.truncated, true);
			assert.equal(stored.status, 202);
			assert.equal(stored.body, "汉".repeat(Math.floor(1024 * 1024 / 3)));
			assert.deepEqual(await latest(request.id, requestCase.id), caseResponse);

			const {result: logs} = (await app.inject("/httpClient/logs")).json();
			assert.equal(logs.length, 4);
			assert.deepEqual(Object.keys(logs[0]).sort(), ["createdAt", "durationMs", "id", "method", "snapshot", "status", "url"]);
		} finally {
			await close();
			await app.close();
		}
	});

	it("POST /send merges collection headers and lets request override", async () => {
		const app = await buildApp();
		const seen: Record<string, string | undefined> = {};
		const {port, close} = await listen((req, res) => {
			seen.app = req.headers["x-app"] as string | undefined;
			seen.authorization = req.headers.authorization;
			res.end("ok");
		});
		try {
			const col = JSON.parse(
				(await app.inject({method: "POST", url: "/httpClient/collections", payload: {name: "h"}})).body
			).result;
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {
					headers: [
						{key: "X-App", value: "shop", enabled: true},
						{key: "Authorization", value: "Bearer col", enabled: true}
					]
				}
			});
			const req = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/requests",
						payload: {
							collectionId: col.id,
							folderId: null,
							name: "get",
							method: "GET",
							url: `http://127.0.0.1:${port}/`
						}
					})
				).body
			).result;
			await app.inject({
				method: "PUT",
				url: `/httpClient/requests/${req.id}`,
				payload: {
					headers: [{key: "X-App", value: "child", enabled: true}],
					authMode: "bearer",
					auth: {token: "req-token"}
				}
			});
			const send = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/send",
						payload: {id: req.id, url: `http://127.0.0.1:${port}/`}
					})
				).body
			);
			assert.equal(send.code, 200);
			assert.equal(seen.app, "child");
			assert.equal(seen.authorization, "Bearer req-token");
		} finally {
			await close();
			await app.close();
		}
	});

	it("POST /send keeps collection Content-Type when request bodyMode is json", async () => {
		const app = await buildApp();
		const seen: Record<string, string | undefined> = {};
		const {port, close} = await listen((req, res) => {
			seen.contentType = req.headers["content-type"] as string | undefined;
			res.end("ok");
		});
		try {
			const col = JSON.parse(
				(await app.inject({method: "POST", url: "/httpClient/collections", payload: {name: "ct"}})).body
			).result;
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {
					headers: [{key: "Content-Type", value: "text/plain", enabled: true}]
				}
			});
			const req = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/requests",
						payload: {
							collectionId: col.id,
							folderId: null,
							name: "json",
							method: "POST",
							url: `http://127.0.0.1:${port}/`
						}
					})
				).body
			).result;
			await app.inject({
				method: "PUT",
				url: `/httpClient/requests/${req.id}`,
				payload: {bodyMode: "json", bodyText: "{}", headers: []}
			});
			const send = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/send",
						payload: {
							id: req.id,
							url: `http://127.0.0.1:${port}/`,
							bodyMode: "json",
							bodyText: "{}"
						}
					})
				).body
			);
			assert.equal(send.code, 200);
			assert.equal(seen.contentType, "text/plain");
		} finally {
			await close();
			await app.close();
		}
	});

	it("POST /send nested sendRequest respects skipInheritHeaders", async () => {
		const app = await buildApp();
		const seen: Record<string, string | undefined> = {};
		const {port, close} = await listen((req, res) => {
			if (req.url === "/a") seen.a = req.headers["x-app"] as string | undefined;
			else if (req.url === "/b") seen.b = req.headers["x-app"] as string | undefined;
			res.end("ok");
		});
		try {
			const col = JSON.parse(
				(await app.inject({method: "POST", url: "/httpClient/collections", payload: {name: "nest"}})).body
			).result;
			await app.inject({
				method: "PATCH",
				url: `/httpClient/collections/${col.id}`,
				payload: {headers: [{key: "X-App", value: "shop", enabled: true}]}
			});
			const b = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/requests",
						payload: {
							collectionId: col.id,
							folderId: null,
							name: "B",
							method: "GET",
							url: `http://127.0.0.1:${port}/b`
						}
					})
				).body
			).result;
			await app.inject({
				method: "PUT",
				url: `/httpClient/requests/${b.id}`,
				payload: {skipInheritHeaders: [col.id]}
			});
			const a = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/requests",
						payload: {
							collectionId: col.id,
							folderId: null,
							name: "A",
							method: "GET",
							url: `http://127.0.0.1:${port}/a`
						}
					})
				).body
			).result;
			await app.inject({
				method: "PUT",
				url: `/httpClient/requests/${a.id}`,
				payload: {preOps: [{type: "sendRequest", requestId: b.id}]}
			});
			const send = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/send",
						payload: {id: a.id, url: `http://127.0.0.1:${port}/a`}
					})
				).body
			);
			assert.equal(send.code, 200);
			assert.equal(seen.a, "shop");
			assert.equal(seen.b, undefined);
		} finally {
			await close();
			await app.close();
		}
	});

	it("POST /export rejects a short password with 400", async () => {
		const app = await buildApp();
		const col = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).body
		).result;
		const res = await app.inject({
			method: "POST",
			url: "/httpClient/export",
			payload: {
				collectionIds: [col.id],
				environmentIds: [],
				password: "12345",
				confirmPassword: "12345"
			}
		});
		assert.equal(JSON.parse(res.body).code, 400);
		await app.close();
	});

	it("PUT /environments/:id/vars returns decrypted values and encrypts at rest", async () => {
		const app = await buildApp();
		const env = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/environments",
					payload: {name: "dev"}
				})
			).body
		).result;
		const first = await app.inject({
			method: "PUT",
			url: `/httpClient/environments/${env.id}/vars`,
			payload: [{key: "token", value: "secret-token"}]
		});
		const listed = JSON.parse(first.body);
		assert.equal(listed.code, 200);
		assert.equal(listed.result[0].value, "secret-token");
		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const stored = getVaultDb()
			.prepare("SELECT value, value_enc FROM http_env_var WHERE key=?")
			.get("token") as {value: string; value_enc: string};
		assert.equal(stored.value, "");
		assert.ok(stored.value_enc.length > 0);
		const second = await app.inject({
			method: "PUT",
			url: `/httpClient/environments/${env.id}/vars`,
			payload: [{key: "token", value: ""}]
		});
		assert.equal(JSON.parse(second.body).code, 200);
		assert.equal(JSON.parse(second.body).result[0].value, "");
		await app.close();
	});

	it("DELETE /environments/:id/vars/:key removes the var", async () => {
		const app = await buildApp();
		const env = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/environments",
					payload: {name: "dev"}
				})
			).body
		).result;
		await app.inject({
			method: "PUT",
			url: `/httpClient/environments/${env.id}/vars`,
			payload: [{key: "token", value: "secret-token", isSecret: true}]
		});
		const deleted = await app.inject({
			method: "DELETE",
			url: `/httpClient/environments/${env.id}/vars/token`
		});
		assert.equal(JSON.parse(deleted.body).code, 200);
		assert.deepEqual(JSON.parse(deleted.body).result, []);
		await app.close();
	});

	it("PUT /collections/:id/vars returns decrypted values and encrypts at rest", async () => {
		const app = await buildApp();
		const col = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).body
		).result;
		const first = await app.inject({
			method: "PUT",
			url: `/httpClient/collections/${col.id}/vars`,
			payload: [{key: "apiKey", value: "col-secret"}]
		});
		assert.equal(JSON.parse(first.body).code, 200);
		assert.equal(JSON.parse(first.body).result[0].value, "col-secret");
		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const stored = getVaultDb()
			.prepare("SELECT value, value_enc FROM http_collection_var WHERE key=?")
			.get("apiKey") as {value: string; value_enc: string};
		assert.equal(stored.value, "");
		assert.ok(stored.value_enc.length > 0);
		await app.close();
	});

	it("GET /collections/:id/tree returns folders and request summaries", async () => {
		const app = await buildApp();
		const col = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/collections",
					payload: {name: "shop"}
				})
			).body
		).result;
		const folder = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/folders",
					payload: {collectionId: col.id, parentId: null, name: "orders"}
				})
			).body
		).result;
		assert.equal(folder.name, "orders");
		const req = JSON.parse(
			(
				await app.inject({
					method: "POST",
					url: "/httpClient/requests",
					payload: {
						collectionId: col.id,
						folderId: folder.id,
						name: "list",
						method: "GET",
						url: "http://x/orders"
					}
				})
			).body
		).result;
		const tree = await app.inject({
			method: "GET",
			url: `/httpClient/collections/${col.id}/tree`
		});
		const body = JSON.parse(tree.body);
		assert.equal(body.code, 200);
		assert.equal(body.result.folders.length, 1);
		assert.equal(body.result.folders[0].name, "orders");
		assert.equal(body.result.requests.length, 1);
		assert.equal(body.result.requests[0].id, req.id);
		assert.equal(body.result.requests[0].folderId, folder.id);
		assert.equal(body.result.requests[0].method, "GET");
		await app.close();
	});

	it("POST /sendSnapshot over a real HTTP connection is not aborted as 499", async () => {
		const app = await buildApp();
		const {port: targetPort, close: closeTarget} = await listen((_req, res) => {
			res.writeHead(200, {"content-type": "application/json"});
			res.end(JSON.stringify({ok: true}));
		});
		try {
			const appPort = await listenApp(app);
			const col = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/collections",
						payload: {name: "hist"}
					})
				).body
			).result;
			const res = await fetch(`http://127.0.0.1:${appPort}/httpClient/sendSnapshot`, {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({
					environmentId: null,
					snapshot: {
						collectionId: col.id,
						method: "GET",
						url: `http://127.0.0.1:${targetPort}/hi`,
						headers: {},
						body: "",
						bodyMode: "none"
					}
				})
			});
			const body = (await res.json()) as {code: number; message?: string; result?: {status: number}};
			assert.equal(body.code, 200, JSON.stringify(body));
			assert.equal(body.result?.status, 200);
		} finally {
			await closeTarget();
			await app.close();
		}
	});

	it("POST /sendSnapshot aborts outbound HTTP when the client disconnects", async () => {
		const app = await buildApp();
		let outboundClosed = false;
		const {port: targetPort, close: closeTarget} = await listen((req) => {
			req.on("close", () => {
				outboundClosed = true;
			});
		});
		try {
			const appPort = await listenApp(app);
			const col = JSON.parse(
				(
					await app.inject({
						method: "POST",
						url: "/httpClient/collections",
						payload: {name: "hist"}
					})
				).body
			).result;
			const ac = new AbortController();
			const pending = fetch(`http://127.0.0.1:${appPort}/httpClient/sendSnapshot`, {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({
					environmentId: null,
					snapshot: {
						collectionId: col.id,
						method: "GET",
						url: `http://127.0.0.1:${targetPort}/hang`,
						headers: {},
						body: "",
						bodyMode: "none"
					}
				}),
				signal: ac.signal
			});
			await new Promise((r) => setTimeout(r, 80));
			ac.abort();
			await assert.rejects(pending);
			const deadline = Date.now() + 2000;
			while (!outboundClosed && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.equal(outboundClosed, true);
		} finally {
			await closeTarget();
			await app.close();
		}
	});
});
