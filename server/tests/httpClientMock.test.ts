import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type {AddressInfo} from "node:net";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-mock-"));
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

async function freePort(): Promise<number> {
	const server = net.createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const port = (server.address() as AddressInfo).port;
	await new Promise<void>((resolve, reject) => {
		server.close((err) => (err ? reject(err) : resolve()));
	});
	return port;
}

async function occupyPort(port: number): Promise<() => Promise<void>> {
	const server = http.createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve());
	});
	return () =>
		new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
}

describe("httpClientMock", () => {
	it("serves example body on method and path", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, updateRequest, setCollectionMock} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "orders",
			method: "GET",
			url: "http://x/api/orders"
		});
		const port = await freePort();
		updateRequest(req.id, {
			url: "http://x/api/orders",
			method: "GET",
			exampleStatus: 201,
			exampleBody: '{"n":1}'
		});
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/api/orders`);
		assert.equal(res.status, 201);
		assert.equal(await res.text(), '{"n":1}');
	});

	it("unknown path is 404", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, updateRequest, setCollectionMock} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "orders",
			method: "GET",
			url: "http://x/api/orders"
		});
		updateRequest(req.id, {exampleStatus: 200, exampleBody: "ok"});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/nope`);
		assert.equal(res.status, 404);
		assert.equal(await res.text(), "Not Found");
	});

	it("EADDRINUSE is 400 端口被占用", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, setCollectionMock} = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = createCollection("shop");
		const port = await freePort();
		const release = await occupyPort(port);
		try {
			await assert.rejects(
				() => setCollectionMock(col.id, true, port),
				(e: Error & {statusCode?: number}) => e.statusCode === 400 && /端口被占用/.test(e.message)
			);
			const {listCollections} = await import("../src/utils/httpClientStore.js");
			assert.equal(listCollections().find((c) => c.id === col.id)?.mockEnabled, false);
		} finally {
			await release();
		}
	});

	it("rejects port 0", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, setCollectionMock} = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = createCollection("shop");
		await assert.rejects(
			() => setCollectionMock(col.id, true, 0),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /端口/.test(e.message)
		);
	});

	it("serves example headers and defaults status 200", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, updateRequest, setCollectionMock} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://x/ping"
		});
		updateRequest(req.id, {
			exampleHeaders: {"x-mock": "yes"},
			exampleBody: "pong"
		});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/ping`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-mock"), "yes");
		assert.equal(await res.text(), "pong");
	});

	it("matches pathname after interpolating env vars", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {
			createCollection,
			createEnvironment,
			createRequest,
			putEnvVar,
			setActiveEnvironment,
			setCollectionMock,
			updateRequest
		} = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = createCollection("shop");
		const env = createEnvironment("dev");
		setActiveEnvironment(env.id);
		putEnvVar({environmentId: env.id, key: "baseUrl", value: "http://x/api", isSecret: false});
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "orders",
			method: "GET",
			url: "{{baseUrl}}/orders"
		});
		updateRequest(req.id, {exampleStatus: 200, exampleBody: "hi"});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/api/orders`);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "hi");
	});

	it("falls back to path from first slash when url is not absolute", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, setCollectionMock, updateRequest} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "legacy",
			method: "post",
			url: "{{baseUrl}}/legacy"
		});
		updateRequest(req.id, {exampleStatus: 200, exampleBody: "legacy-ok"});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/legacy`, {method: "POST"});
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "legacy-ok");
	});

	it("re-enabling the same collection stops then starts", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, setCollectionMock, updateRequest} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "orders",
			method: "GET",
			url: "http://x/api/orders"
		});
		updateRequest(req.id, {exampleStatus: 201, exampleBody: '{"n":1}'});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/api/orders`);
		assert.equal(res.status, 201);
		assert.equal(await res.text(), '{"n":1}');
	});

	it("disabling mock closes the listener", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, setCollectionMock, listCollections} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		createRequest({
			collectionId: col.id,
			folderId: null,
			name: "ping",
			method: "GET",
			url: "http://x/ping"
		});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		assert.equal(listCollections().find((c) => c.id === col.id)?.mockEnabled, true);
		assert.equal(listCollections().find((c) => c.id === col.id)?.mockPort, port);
		await setCollectionMock(col.id, false);
		assert.equal(listCollections().find((c) => c.id === col.id)?.mockEnabled, false);
		await new Promise((r) => setImmediate(r));
		await assert.rejects(() => fetch(`http://127.0.0.1:${port}/ping`));
	});

	it("setCollectionMock saves port when disabled", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, setCollectionMock, listCollections} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		assert.equal(listCollections().find((c) => c.id === col.id)?.mockPort, 18080);
		await setCollectionMock(col.id, false, 23456);
		const saved = listCollections().find((c) => c.id === col.id);
		assert.equal(saved?.mockEnabled, false);
		assert.equal(saved?.mockPort, 23456);
	});

	it("does not randomize @ in the saved URL when matching", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const {createCollection, createRequest, updateRequest, setCollectionMock} = await import(
			"../src/utils/httpClientStore.js"
		);
		ensureVaultDb();
		const col = createCollection("shop");
		const req = createRequest({
			collectionId: col.id,
			folderId: null,
			name: "at",
			method: "GET",
			url: "http://x/@cname"
		});
		updateRequest(req.id, {exampleBody: "fixed"});
		const port = await freePort();
		await setCollectionMock(col.id, true, port);
		const res = await fetch(`http://127.0.0.1:${port}/@cname`);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "fixed");
	});
});
