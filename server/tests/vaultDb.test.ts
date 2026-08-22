import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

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
