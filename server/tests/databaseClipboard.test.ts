import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import Fastify from "fastify";
import {databaseManagerRoutes} from "../src/routes/databaseManager.js";
import {databaseClipboardClientKey} from "../src/utils/databaseClipboardStore.js";
import {isLoopbackProxyAddress} from "../src/utils/lanReceiveInbox.js";
import {rejectMcpDatabaseHttp} from "../src/utils/mcpDatabaseHttp.js";
import {closeVaultDb, getVaultDb} from "../src/utils/vaultDb.js";
import {modifyUserKey, resetToDefaultKey, setUserKey, unlockUserKey} from "../src/utils/vaultService.js";
import {clearVaultSession} from "../src/utils/vaultSession.js";

test("normalizes local aliases and canonicalizes remote IPv4 and IPv6 addresses", () => {
	const localInterfaces = {
		en0: [
			{address: "192.0.2.50", family: "IPv4" as const, netmask: "255.255.255.0", cidr: "192.0.2.50/24", mac: "", internal: false},
			{address: "fe80::123", family: "IPv6" as const, netmask: "ffff:ffff:ffff:ffff::", cidr: "fe80::123/64", mac: "", internal: false, scopeid: 1},
		],
	};
	for (const address of ["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "192.0.2.50", "::FFFF:c000:232", "fe80::123%en0"]) {
		assert.equal(databaseClipboardClientKey(address, localInterfaces), "local");
	}
	assert.equal(databaseClipboardClientKey("::ffff:192.0.2.20", localInterfaces), "192.0.2.20");
	assert.equal(databaseClipboardClientKey("2001:0DB8:0:0:0:0:0:3", localInterfaces), "2001:db8::3");
	assert.throws(() => databaseClipboardClientKey("127.0.0.1%en0", localInterfaces), /无法识别客户端地址/);
});

test("persists one encrypted clipboard per request IP and only restores exact matches", async (t) => {
	const previous = process.env.SQLITE_DIR;
	const directory = await mkdtemp(join(tmpdir(), "node-tools-clipboard-"));
	process.env.SQLITE_DIR = directory;
	const app = Fastify({trustProxy: isLoopbackProxyAddress});
	t.after(async () => {
		await app.close();
		clearVaultSession();
		closeVaultDb();
		if (previous === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previous;
		await rm(directory, {recursive: true, force: true});
	});
	app.addHook("onRequest", rejectMcpDatabaseHttp);
	await app.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	const clipboard = "/databaseManager/clipboard";
	const access = (method: "PUT" | "POST", payload: object, remoteAddress: string, headers: Record<string, string> = {}) =>
		app.inject({
			method, url: method === "PUT" ? clipboard : clipboard + "/resolve", payload,
			remoteAddress, headers: {"x-node-tools-database": "1", ...headers},
		});
	const save = async (cells: string[], ip: string, headers?: Record<string, string>) =>
		(await access("PUT", {cells}, ip, headers)).json();
	const resolve = async (text: string, ip: string, headers?: Record<string, string>) => {
		const response = await access("POST", {text}, ip, headers);
		assert.equal(response.headers["cache-control"], "no-store");
		return response.json().result as string[] | null;
	};
	const values = ["私有样例\n下一行", "备注", ""];
	const text = values.join("\n");
	const desktop = "127.0.0.1";
	const clientA = "192.0.2.33";
	const clientB = "192.0.2.34";
	assert.equal(await resolve(text, desktop), null);
	assert.equal((await save(values, desktop)).success, true);
	assert.equal((await save(["私有样例", "下一行\n备注", ""], clientA)).success, true);
	const row = getVaultDb().prepare("SELECT cells_enc FROM database_grid_clipboard WHERE client_key = 'local'").get() as {cells_enc: string};
	assert.ok(row.cells_enc);
	assert.doesNotMatch(row.cells_enc, /私有样例|备注/);
	closeVaultDb();

	assert.deepEqual(await resolve(text, "::1"), values);
	assert.deepEqual(await resolve(text, "::ffff:127.0.0.1"), values);
	assert.deepEqual(await resolve(text, clientA), ["私有样例", "下一行\n备注", ""]);
	assert.deepEqual(await resolve(text, desktop, {"x-forwarded-for": clientA}), ["私有样例", "下一行\n备注", ""]);
	assert.equal(await resolve(text, clientB, {host: "localhost", "x-forwarded-for": desktop}), null);
	assert.equal(await resolve("another external clipboard", desktop), null);
	assert.equal(await resolve(text.replaceAll("\n", "\r\n"), desktop), null);
	assert.deepEqual(await resolve(text, desktop), values);
	const newValue = ["single\nmultiline"];
	assert.equal((await save(newValue, desktop)).success, true);
	assert.equal(await resolve(text, desktop), null);
	assert.deepEqual(await resolve(newValue[0]!, desktop), newValue);
	assert.equal((await access("PUT", {cells: []}, desktop)).json().code, 400);
	assert.equal((await access("PUT", {cells: ["forbidden"]}, desktop, {"sec-fetch-site": "cross-site"})).json().code, 403);
	assert.equal((await access("POST", {text}, desktop, {authorization: "Bearer ntmcp_test"})).statusCode, 403);

	setUserKey({key: "fixture-old-key", confirmKey: "fixture-old-key", idleTimeout: 5, idleUnit: "minutes"});
	modifyUserKey({oldKey: "fixture-old-key", newKey: "fixture-new-key", confirmNewKey: "fixture-new-key"});
	clearVaultSession();
	assert.equal((await access("POST", {text: newValue[0]}, desktop)).json().vaultLocked, true);
	unlockUserKey({key: "fixture-new-key", idleTimeout: 5, idleUnit: "minutes"});
	assert.deepEqual(await resolve(newValue[0]!, desktop), newValue);
	resetToDefaultKey({oldKey: "fixture-new-key"});
	assert.equal(await resolve(newValue[0]!, desktop), null);
});
