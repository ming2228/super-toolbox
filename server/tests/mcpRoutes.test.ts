import assert from "node:assert/strict";
import {mkdtemp, mkdir, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, test} from "node:test";
import Fastify, {type FastifyInstance} from "fastify";
import {mcpRoutes} from "../src/routes/mcp.js";
import {mcpSettingsRoutes} from "../src/routes/mcpSettings.js";
import {vaultRoutes} from "../src/routes/vault.js";
import {createCollection, createRequest, createRequestCase, getRequest, listSendLogs} from "../src/utils/httpClientStore.js";
import {closeVaultDb, getVaultDb} from "../src/utils/vaultDb.js";
import {resetToDefaultKey, setUserKey} from "../src/utils/vaultService.js";
import {clearVaultSession, resetUnlockFailures} from "../src/utils/vaultSession.js";
import type {McpPermission} from "../../shared/mcpPermissions.js";

const vaultPassword = "fixture-mcp-key";
let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "node-tools-mcp-"));
	process.env.SQLITE_DIR = directory;
	app = Fastify();
	await app.register(vaultRoutes, {prefix: "/vault"});
	await app.register(mcpSettingsRoutes, {prefix: "/mcpSettings"});
	await app.register(mcpRoutes);
	await app.ready();
});

afterEach(async () => {
	await app.close();
	clearVaultSession();
	resetUnlockFailures();
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	await rm(directory, {recursive: true, force: true});
});

async function unlockSettings() {
	setUserKey({key: vaultPassword, confirmKey: vaultPassword, idleTimeout: 30, idleUnit: "minutes"});
	clearVaultSession();
	const response = await app.inject({
		method: "POST", url: "/vault/unlock", payload: {key: vaultPassword, idleTimeout: 30, idleUnit: "minutes"}
	});
	assert.equal(response.json().code, 200, response.body);
	assert.match(String(response.headers["set-cookie"]), /Path=\/mcpSettings; HttpOnly; SameSite=Strict/);
	return {cookie: String(response.headers["set-cookie"]).split(";")[0]!, "x-node-tools-mcp-settings": "1"};
}

async function createKey(headers: Awaited<ReturnType<typeof unlockSettings>>, permissions: McpPermission[], name = "fixture") {
	const response = await app.inject({method: "POST", url: "/mcpSettings/keys", headers, payload: {name, permissions}});
	assert.equal(response.json().code, 200, response.body);
	return response.json().result as {token: string; key: {id: string; name: string}};
}

function readRpc(response: Awaited<ReturnType<FastifyInstance["inject"]>>) {
	if (response.headers["content-type"]?.includes("text/event-stream")) {
		const message = response.body.split("\n").find((line) => line.startsWith("data: "));
		assert.ok(message, response.body);
		return JSON.parse(message.slice(6));
	}
	return response.json();
}

async function rpc(token: string, method: string, params: object = {}, moreHeaders: Record<string, string> = {}) {
	const response = await app.inject({
		method: "POST", url: "/mcp",
		headers: {authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", ...moreHeaders},
		payload: {jsonrpc: "2.0", id: 1, method, params}
	});
	return {status: response.statusCode, body: readRpc(response)};
}

async function call(token: string, name: string, args: object = {}) {
	const {status, body} = await rpc(token, "tools/call", {name, arguments: args});
	assert.equal(status, 200, JSON.stringify(body));
	assert.ok(body.result, JSON.stringify(body));
	return body.result;
}

test("requires a Vault password to administer multiple hashed keys and enforces revocation", async () => {
	const locked = await app.inject({url: "/mcpSettings/"});
	assert.equal(locked.json().code, 403);
	const admin = await unlockSettings();
	assert.equal((await app.inject({url: "/mcpSettings/"})).json().code, 403);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 200);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 200);
	const crossOrigin = await app.inject({url: "/mcpSettings/", headers: {...admin, "sec-fetch-site": "same-site"}});
	assert.equal(crossOrigin.json().code, 403);
	const first = await createKey(admin, ["strings"], "first");
	const second = await createKey(admin, ["logs.read"], "second");
	const list = await app.inject({url: "/mcpSettings/", headers: admin});
	assert.equal(list.json().result.keys.length, 2);
	assert.ok(list.json().result.addresses.every((url: string) => /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/mcp$/.test(url)));
	assert.ok(!list.body.includes(first.token));
	const rows = getVaultDb().prepare("SELECT token_hash FROM mcp_key").all();
	assert.ok(!JSON.stringify(rows).includes(first.token));

	const handshake = await rpc(first.token, "initialize", {
		protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {name: "fixture", version: "1"}
	});
	assert.equal(handshake.status, 200);
	assert.equal(handshake.body.result.serverInfo.name, "node-tools");
	const listed = (await rpc(first.token, "tools/list")).body.result.tools;
	assert.ok(listed.every(({name}: {name: string}) => name.startsWith("string_")));
	assert.ok(listed.some(({name}: {name: string}) => name === "string_json_format"));
	assert.deepEqual((await call(first.token, "string_json_format", {input: '{"a": 1}', space: 0})).structuredContent, {text: '{"a":1}'});
	assert.equal((await call(first.token, "string_json_format", {input: "invalid"})).isError, true);
	assert.equal((await rpc(first.token, "tools/call", {name: "log_list_directories", arguments: {}})).body.error.code, -32602);
	assert.equal((await rpc(first.token, "tools/list", {}, {host: "untrusted.invalid"})).status, 403);
	assert.equal((await rpc(first.token, "tools/list", {}, {origin: "https://untrusted.invalid"})).status, 403);

	const keyUrl = `/mcpSettings/keys/${first.key.id}`;
	await app.inject({method: "PATCH", url: keyUrl, headers: admin, payload: {enabled: false}});
	assert.equal((await rpc(first.token, "tools/list")).status, 401);
	assert.equal((await rpc(second.token, "tools/list")).status, 200);
	await app.inject({method: "PATCH", url: keyUrl, headers: admin, payload: {enabled: true}});
	assert.equal((await rpc(first.token, "tools/list")).status, 200);
	await app.inject({method: "DELETE", url: keyUrl, headers: admin});
	assert.equal((await rpc(first.token, "tools/list")).status, 401);
	resetToDefaultKey({oldKey: vaultPassword});
	assert.equal((await rpc(second.token, "tools/list")).status, 401);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);
});

test("shares the Vault browser session across reloads and revokes it when Vault locks or expires", async () => {
	const admin = await unlockSettings();
	const first = (await app.inject({url: "/mcpSettings/", headers: admin})).json().result.vaultRemainingMs;
	const originalClock = Date.now;
	Date.now = () => originalClock() + 1000;
	try {
		const second = (await app.inject({url: "/mcpSettings/", headers: admin})).json().result.vaultRemainingMs;
		assert.ok(second <= first - 1000, "reading the page does not keep Vault unlocked");
	} finally {
		Date.now = originalClock;
	}
	const noWriteHeader = await app.inject({method: "POST", url: "/mcpSettings/keys",
		headers: {cookie: admin.cookie}, payload: {name: "fixture", permissions: ["strings"]}});
	assert.equal(noWriteHeader.json().code, 403);

	const lock = await app.inject({method: "POST", url: "/vault/lock"});
	assert.match(String(lock.headers["set-cookie"]), /Max-Age=0/);
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);

	const next = await app.inject({method: "POST", url: "/vault/unlock",
		payload: {key: vaultPassword, idleTimeout: 1, idleUnit: "minutes"}});
	assert.equal(next.json().code, 200);
	const headers = {cookie: String(next.headers["set-cookie"]).split(";")[0]!};
	assert.equal((await app.inject({url: "/mcpSettings/", headers: admin})).json().code, 403);
	const data = (await app.inject({url: "/mcpSettings/", headers})).json().result;
	assert.ok(data.vaultRemainingMs > 0);
	const realNow = Date.now;
	Date.now = () => realNow() + data.vaultRemainingMs + 50;
	try {
		assert.equal((await app.inject({url: "/mcpSettings/", headers})).json().code, 403);
	} finally {
		Date.now = realNow;
	}
});

test("searches, reads, and time-locates logs inside the authorized directory", async () => {
	const root = join(await realpath(directory), "logs");
	await mkdir(root);
	await writeFile(join(root, "server.log"),
		"2026-12-03 09:55:00 ERROR alpha\r\n2026-12-03 10:01:00 INFO [literal]\r\n2026-12-03 11:00:00 ERROR beta");
	await writeFile(join(directory, "outside.log"), "outside");
	await symlink(join(directory, "outside.log"), join(root, "outside.log"), "file");
	const admin = await unlockSettings();
	const dirs = await app.inject({
		method: "PUT", url: "/mcpSettings/log-directories", headers: admin, payload: {paths: [root]}
	});
	assert.equal(dirs.json().code, 200);
	const directoryId = dirs.json().result[0].id;
	const {token} = await createKey(admin, ["logs.read"]);
	assert.deepEqual((await call(token, "log_list_files", {directoryId})).structuredContent.files, ["server.log"]);
	const matches = (await call(token, "log_search", {directoryId, query: "error", regex: false})).structuredContent.matches;
	assert.deepEqual(matches.map(({line}: {line: number}) => line), [1, 3]);
	assert.equal((await call(token, "log_search", {directoryId, query: "[literal]"})).structuredContent.matches.length, 1);
	const near = (await call(token, "log_locate_time", {directoryId, time: "2026/12/03 10:00"})).structuredContent.matches;
	assert.deepEqual(near.map(({line}: {line: number}) => line), [2, 1]);
	assert.equal((await call(token, "log_locate_time", {directoryId, time: "2026-12-03", rangeMinutes: 0})).structuredContent.matches.length, 3);
	const context = (await call(token, "log_read_lines", {directoryId, path: "server.log", startLine: 2, lineCount: 1})).structuredContent.lines;
	assert.deepEqual(context, [{line: 2, text: "2026-12-03 10:01:00 INFO [literal]", truncated: false}]);
	for (const path of ["../outside.log", "outside.log"]) {
		assert.equal((await call(token, "log_read_lines", {directoryId, path, startLine: 1})).isError, true);
	}
});

test("validates Redis batch permissions before connecting to Redis", async () => {
	const admin = await unlockSettings();
	const {token} = await createKey(admin, ["redis.write"]);
	const denied = await call(token, "redis_batch", {
		targets: [{connectionId: "unused", db: 1}], deletes: ["demo"], writes: []
	});
	assert.equal(denied.isError, true);
	assert.match(denied.content[0].text, /权限/);
	const listed = (await rpc(token, "tools/list")).body.result.tools;
	assert.ok(listed.some(({name}: {name: string}) => name === "redis_batch"));
	assert.ok(!listed.some(({name}: {name: string}) => name === "redis_delete_key"));
});

test("executes a stored HTTP case and records its result without changing the request", async () => {
	const admin = await unlockSettings();
	const {token} = await createKey(admin, ["http.execute", "http.read"]);
	const upstream = Fastify();
	upstream.get("/fixture", async (request, reply) => reply.code(201).send({query: request.query}));
	const address = await upstream.listen({host: "127.0.0.1", port: 0});
	try {
		const collection = createCollection("fixture");
		const request = createRequest({collectionId: collection.id, folderId: null,
			name: "fixture", method: "GET", url: `${address}/fixture`});
		const before = getRequest(request.id);
		const testCase = createRequestCase({requestId: request.id, name: "case fixture"});
		const sentRequest = await call(token, "http_send_saved", {requestId: request.id});
		assert.equal(sentRequest.structuredContent.response.status, 201);
		const sent = await call(token, "http_send_saved", {requestId: request.id, caseId: testCase.id});
		assert.equal(sent.structuredContent.response.status, 201);
		assert.deepEqual(getRequest(request.id), before);
		assert.equal(listSendLogs().length, 2);
		const latest = await call(token, "http_latest_response", {requestId: request.id, caseId: testCase.id});
		assert.equal(latest.structuredContent.response.status, 201);
	} finally {
		await upstream.close();
	}
});
