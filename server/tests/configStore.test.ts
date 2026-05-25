import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-store-"));
	process.env.CONFIG_STORE_DIR = tmpDir;
});

afterEach(async () => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmpDir, {recursive: true, force: true});
	const {lockConfig} = await import("../src/utils/configStore.js");
	lockConfig();
});

describe("configStore", () => {
	it("creates and lists redis connections without password in response", async () => {
		const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
		const conn = createRedisConnection({
			name: "local",
			host: "127.0.0.1",
			port: 6379,
			password: "secret123"
		});
		assert.equal(conn.hasPassword, true);
		assert.equal((conn as Record<string, unknown>).password, undefined);
		const list = listRedisConnections();
		assert.equal(list.length, 1);
		assert.equal(list[0].name, "local");
	});

	it("update keeps password when password field empty", async () => {
		const {createRedisConnection, updateRedisConnection, getRedisConnectionPassword} = await import("../src/utils/configStore.js");
		const created = createRedisConnection({name: "a", host: "127.0.0.1", port: 6379, password: "old"});
		updateRedisConnection(created.id, {name: "a", host: "127.0.0.1", port: 6379});
		assert.equal(getRedisConnectionPassword(created.id), "old");
	});

	it("omits keyDelimiter when colon default", async () => {
		const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
		const conn = createRedisConnection({
			name: "delim-default",
			host: "127.0.0.1",
			port: 6379,
			keyDelimiter: ":"
		});
		const listed = listRedisConnections().find(c => c.id === conn.id);
		assert.equal(listed?.keyDelimiter, undefined);
	});

	it("stores non-default keyDelimiter", async () => {
		const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
		const conn = createRedisConnection({
			name: "delim-slash",
			host: "127.0.0.1",
			port: 6379,
			keyDelimiter: "/"
		});
		const listed = listRedisConnections().find(c => c.id === conn.id);
		assert.equal(listed?.keyDelimiter, "/");
	});
});
