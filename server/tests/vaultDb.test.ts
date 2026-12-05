import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-db-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("vaultDb", () => {
	it("creates tables and seeds user_key_enabled=0", async () => {
		const {
			ensureVaultDb,
			isUserKeyEnabled,
			getConfigContent,
			USER_KEY_ENABLED_NOTE,
			CONFIG_ID_USER_KEY_ENABLED
		} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		assert.equal(isUserKeyEnabled(), false);
		assert.equal(getConfigContent(CONFIG_ID_USER_KEY_ENABLED), "0");
		const row = ensureVaultDb()
			.prepare(`SELECT note FROM app_config WHERE id = ?`)
			.get(CONFIG_ID_USER_KEY_ENABLED) as {note: string};
		assert.equal(row.note, USER_KEY_ENABLED_NOTE);
		assert.ok(fs.existsSync(path.join(tmp, "app-store.db")));
	});

	it("adds generation and name columns to older database consoles and preserves their drafts and status", async () => {
		const {closeVaultDb, ensureVaultDb, VAULT_DB_FILENAME} = await import("../src/utils/vaultDb.js");
		const old = new Database(path.join(tmp, VAULT_DB_FILENAME));
		try {
			old.exec(`
				CREATE TABLE database_console (
					id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id TEXT NOT NULL, connection_name TEXT NOT NULL,
					database_name TEXT, sql TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER
				);
				INSERT INTO database_console (id, connection_id, connection_name, database_name, sql, opened_at, closed_at)
				VALUES (3, 'fixture', 'Fixture', 'sample', 'SELECT 1', 10, NULL),
					(4, 'fixture', 'Fixture', 'sample', 'SELECT 2', 12, 15);
			`);
		} finally {
			old.close();
		}
		const db = ensureVaultDb();
		const rows = `SELECT id, database_name, sql, closed_at, generation, name FROM database_console ORDER BY id`;
		assert.deepEqual(db.prepare(rows).all(), [
			{id: 3, database_name: "sample", sql: "SELECT 1", closed_at: null, generation: 1, name: null},
			{id: 4, database_name: "sample", sql: "SELECT 2", closed_at: 15, generation: 1, name: null}
		]);
		db.prepare(`UPDATE database_console SET generation = 2, name = '订单核对' WHERE id = 4`).run();
		closeVaultDb();
		assert.deepEqual(ensureVaultDb().prepare(`SELECT generation, name FROM database_console WHERE id = 4`).get(),
			{generation: 2, name: "订单核对"});
	});

	it("stores Redis key filter preference in app_config", async () => {
		const {
			ensureVaultDb,
			getConfigContent,
			getRedisKeyFilterPreference,
			setRedisKeyFilterPreference,
			CONFIG_ID_REDIS_KEY_FILTER,
			REDIS_KEY_FILTER_NOTE
		} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		setRedisKeyFilterPreference({locked: true, value: "orders:*"});
		assert.deepEqual(getRedisKeyFilterPreference(), {locked: true, value: "orders:*"});
		assert.equal(getConfigContent(CONFIG_ID_REDIS_KEY_FILTER), "{\"locked\":true,\"value\":\"orders:*\"}");
		const row = ensureVaultDb()
			.prepare(`SELECT note FROM app_config WHERE id = ?`)
			.get(CONFIG_ID_REDIS_KEY_FILTER) as {note: string};
		assert.equal(row.note, REDIS_KEY_FILTER_NOTE);
	});

	it("stores the selected DB for each Redis connection", async () => {
		const {
			ensureVaultDb,
			getRedisSelectedDbPreferences,
			setRedisSelectedDbPreferences
		} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		setRedisSelectedDbPreferences({primary: 3, analytics: 9});
		assert.deepEqual(getRedisSelectedDbPreferences(), {primary: 3, analytics: 9});
	});
});
