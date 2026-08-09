import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "redis-acct-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {clearVaultSession, resetUnlockFailures} = await import("../src/utils/vaultSession.js");
	closeVaultDb();
	clearVaultSession();
	resetUnlockFailures();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("redisAccountStore", () => {
	it("create + list: list works; public DTO has no credentials", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "local",
			host: "127.0.0.1",
			port: 6379,
			db: 0,
			username: "redis-user",
			password: "secret-pass",
			tls: false
		});

		assert.equal(created.name, "local");
		assert.equal(created.host, "127.0.0.1");
		assert.ok(created.id);
		assert.ok(typeof created.updateAt === "number");
		assert.ok(!("password" in created));
		assert.ok(!("username" in created));
		assert.ok(!("hasPassword" in created));
		assert.ok(!("hasUsername" in created));

		const listed = store.listRedisAccounts();
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, created.id);
		assert.ok(!("password" in listed[0]));
		assert.ok(!("hasPassword" in listed[0]));
	});

	it("create without unlock when user key enabled throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();

		assert.throws(
			() =>
				store.createRedisAccount({
					name: "locked",
					host: "127.0.0.1",
					port: 6379
				}),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("getRedisAccountForConnect decrypts username and password", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "connect",
			host: "10.0.0.1",
			port: 6380,
			username: "u1",
			password: "p1"
		});

		const conn = store.getRedisAccountForConnect(created.id);
		assert.equal(conn.username, "u1");
		assert.equal(conn.password, "p1");
		assert.equal(conn.host, "10.0.0.1");
		assert.equal(conn.port, 6380);
	});

	it("update preserves omitted db, tls, and keyDelimiter", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "partial",
			host: "127.0.0.1",
			port: 6379,
			db: 2,
			tls: true,
			keyDelimiter: "/",
			password: "pw"
		});

		store.updateRedisAccount(created.id, {
			name: "partial-renamed",
			host: "127.0.0.1",
			port: 6379
		});

		const listed = store.listRedisAccounts().find((c) => c.id === created.id);
		assert.equal(listed?.name, "partial-renamed");
		assert.equal(listed?.db, 2);
		assert.equal(listed?.tls, true);
		assert.equal(listed?.keyDelimiter, "/");
	});

	it("update with empty username keeps old username", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "user-keep",
			host: "127.0.0.1",
			port: 6379,
			username: "redis-user",
			password: "pw"
		});

		store.updateRedisAccount(created.id, {
			name: "user-keep",
			host: "10.0.0.2",
			port: 6379,
			username: ""
		});

		const listed = store.listRedisAccounts().find((c) => c.id === created.id);
		assert.equal(listed?.host, "10.0.0.2");

		const conn = store.getRedisAccountForConnect(created.id);
		assert.equal(conn.username, "redis-user");
	});

	it("update with omitted password keeps old password", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "upd",
			host: "127.0.0.1",
			port: 6379,
			password: "keep-me"
		});

		store.updateRedisAccount(created.id, {
			name: "upd-renamed",
			host: "127.0.0.1",
			port: 6379
		});

		const conn = store.getRedisAccountForConnect(created.id);
		assert.equal(conn.password, "keep-me");
		assert.equal(conn.name, "upd-renamed");
	});

	it("update with empty password keeps old password", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "pwd-empty",
			host: "127.0.0.1",
			port: 6379,
			password: "keep-me"
		});

		store.updateRedisAccount(created.id, {
			name: "pwd-empty",
			host: "127.0.0.1",
			port: 6379,
			password: ""
		});

		const conn = store.getRedisAccountForConnect(created.id);
		assert.equal(conn.password, "keep-me");
	});

	it("list succeeds when vault locked; getRedisAccountForConnect throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "list-locked",
			host: "127.0.0.1",
			port: 6379,
			password: "pw"
		});

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();

		const listed = store.listRedisAccounts();
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, created.id);
		assert.equal(listed[0].name, "list-locked");

		assert.throws(
			() => store.getRedisAccountForConnect(created.id),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("deleteAllRedisAccounts empties table", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		store.createRedisAccount({name: "a", host: "h", port: 6379});
		store.createRedisAccount({name: "b", host: "h", port: 6379});
		assert.equal(store.listRedisAccounts().length, 2);

		store.deleteAllRedisAccounts();
		assert.equal(store.listRedisAccounts().length, 0);
	});
});
