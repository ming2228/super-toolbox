import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-svc-"));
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

describe("vaultService", () => {
	it("setUserKey then unlock round-trip; wrong key increments failCount", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, true);
		assert.equal(svc.getVaultStatus().unlocked, true);
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		clearVaultSession();
		assert.equal(svc.getVaultStatus().unlocked, false);
		assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 1);
		svc.unlockUserKey({key: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(svc.getVaultStatus().unlocked, true);
		assert.equal(svc.getVaultStatus().failCount, 0);
	});

	it("setUserKey reencrypts; resetToDefault clears all ciphers", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {getCipher, CIPHER_ID_CANARY} = await import("../src/utils/vaultDb.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", JSON.stringify({password: "p@ss"}));
		svc.setUserKey({
			key: "secret1",
			confirmKey: "secret1",
			idleTimeout: 1,
			idleUnit: "hours",
			hint: "my hint",
		});
		assert.equal(svc.getCipherPlain("demo1"), JSON.stringify({password: "p@ss"}));
		assert.ok(getCipher(CIPHER_ID_CANARY));
		assert.equal(svc.getVaultStatus().keyHint, "my hint");
		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.equal(svc.getVaultStatus().keyHint, null);
		assert.equal(getCipher(CIPHER_ID_CANARY), null);
		assert.equal(getCipher("demo1"), null);
	});

	it("setUserKey twice fails with guard message", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.throws(
			() =>
				svc.setUserKey({
					key: "secret2",
					confirmKey: "secret2",
					idleTimeout: 30,
					idleUnit: "minutes",
				}),
			(err: Error) => {
				assert.match(err.message, /已设置用户密钥，请使用修改密钥/);
				assert.equal((err as {statusCode?: number}).statusCode, 400);
				return true;
			}
		);
	});

	it("verifyUserKey increments failCount on wrong key; success clears it without unlocking", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 2, idleUnit: "hours"});
		clearVaultSession();
		assert.throws(() => svc.verifyUserKey("bad"), /不正确/);
		assert.equal(svc.getVaultStatus().failCount, 1);
		assert.equal(svc.getVaultStatus().unlocked, false);
		svc.verifyUserKey("secret1");
		assert.equal(svc.getVaultStatus().failCount, 0);
		assert.equal(svc.getVaultStatus().unlocked, false);
	});

	it("wipeResetAfterFailures only after 3 fails and clears ciphers", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.putCipherPlain("demo1", "x");
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.throws(() => svc.getCipherPlain("demo1"));
	});

	it("setUserKey stores hint; status returns it when locked; wipe clears", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		ensureVaultDb();
		svc.setUserKey({
			key: "secret1",
			confirmKey: "secret1",
			idleTimeout: 30,
			idleUnit: "minutes",
			hint: "  pet name  ",
		});
		assert.equal(svc.getVaultStatus().keyHint, "pet name");
		clearVaultSession();
		assert.equal(svc.getVaultStatus().unlocked, false);
		assert.equal(svc.getVaultStatus().keyHint, "pet name");
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
		assert.equal(svc.getVaultStatus().keyHint, null);
	});

	it("setUserKey overlong hint rejects before enabling user key", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		assert.throws(
			() =>
				svc.setUserKey({
					key: "secret1",
					confirmKey: "secret1",
					idleTimeout: 30,
					idleUnit: "minutes",
					hint: "x".repeat(65),
				}),
			/提示|64|长度/
		);
		assert.equal(svc.getVaultStatus().userKeyEnabled, false);
	});

	it("setUserKey and modifyUserKey reencrypt redis accounts; connect still works", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		const created = store.createRedisAccount({
			name: "vault-rotate",
			host: "127.0.0.1",
			port: 6379,
			password: "redis-secret"
		});

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(store.getRedisAccountForConnect(created.id).password, "redis-secret");

		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.equal(store.getRedisAccountForConnect(created.id).password, "redis-secret");
	});

	it("setUserKey and modifyUserKey reencrypt cos accounts; secrets still decrypt", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		const created = store.createCosAccount({
			name: "vault-cos-rotate",
			secretId: "AKIDrotate",
			secretKey: "SKrotate"
		});

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		const afterSet = store.getCosAccountSecrets(created.id);
		assert.equal(afterSet.secretId, "AKIDrotate");
		assert.equal(afterSet.secretKey, "SKrotate");

		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		const afterModify = store.getCosAccountSecrets(created.id);
		assert.equal(afterModify.secretId, "AKIDrotate");
		assert.equal(afterModify.secretKey, "SKrotate");
	});

	it("resetToDefaultKey and wipeResetAfterFailures clear cos accounts", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		store.createCosAccount({name: "cos-wipe-a", secretId: "AKID1", secretKey: "SK1"});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(store.listCosAccounts().length, 1);

		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(store.listCosAccounts().length, 0);

		store.createCosAccount({name: "cos-wipe-b", secretId: "AKID2", secretKey: "SK2"});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(store.listCosAccounts().length, 0);
	});

	it("resetToDefaultKey and wipeResetAfterFailures clear redis accounts", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/redisAccountStore.js");
		ensureVaultDb();

		store.createRedisAccount({name: "wipe-a", host: "h", port: 6379, password: "p1"});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(store.listRedisAccounts().length, 1);

		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(store.listRedisAccounts().length, 0);

		store.createRedisAccount({name: "wipe-b", host: "h", port: 6379, password: "p2"});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(store.listRedisAccounts().length, 0);
	});

	it("setUserKey and modifyUserKey reencrypt sql project secrets; secrets still decrypt", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();

		const created = store.createConnectionProject(
			{name: "vault-sql-rotate", dialect: "sqlite", sqlitePath: "/tmp/rotate.db", username: "u1", password: "sql-secret"},
			{tables: []}
		);

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(store.getConnectionSecrets(created.id).password, "sql-secret");

		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.equal(store.getConnectionSecrets(created.id).password, "sql-secret");
	});

	it("resetToDefaultKey and wipeResetAfterFailures clear sql project secrets but keep the project rows", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();

		const created = store.createConnectionProject(
			{name: "wipe-sql-a", dialect: "sqlite", sqlitePath: "/tmp/wipe-a.db", username: "u", password: "p1"},
			{tables: []}
		);
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		assert.equal(store.getConnectionSecrets(created.id).password, "p1");

		svc.resetToDefaultKey({oldKey: "secret1"});
		assert.equal(store.getProject(created.id).name, "wipe-sql-a");
		assert.equal(store.getConnectionSecrets(created.id).password, "");

		const created2 = store.createConnectionProject(
			{name: "wipe-sql-b", dialect: "sqlite", sqlitePath: "/tmp/wipe-b.db", username: "u", password: "p2"},
			{tables: []}
		);
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		assert.equal(store.getProject(created2.id).name, "wipe-sql-b");
		assert.equal(store.getConnectionSecrets(created2.id).password, "");
	});

	it("setUserKey and modifyUserKey reencrypt http env and collection secret vars; secrets still decrypt", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const store = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();

		const col = store.createCollection("vault-http");
		const env = store.createEnvironment("dev");
		store.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "env-secret",
			isSecret: true
		});
		store.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: "col-secret",
			isSecret: true
		});
		store.setCollectionSwaggerSourceUrl(col.id, "http://swagger.test");
		store.setCollectionSwaggerBasicAuth(col.id, "admin", "swagger-pass");

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		let vars = resolveMergedVars(col.id, env.id);
		assert.equal(vars.token, "env-secret");
		assert.equal(vars.apiKey, "col-secret");
		assert.equal(store.getCollection(col.id).swaggerBasicPassword, "swagger-pass");

		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		vars = resolveMergedVars(col.id, env.id);
		assert.equal(vars.token, "env-secret");
		assert.equal(vars.apiKey, "col-secret");
		assert.equal(store.getCollection(col.id).swaggerBasicPassword, "swagger-pass");
	});

	it("resetToDefaultKey and wipeResetAfterFailures clear http var ciphertexts but keep rows", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();

		const col = store.createCollection("wipe-http-a");
		const env = store.createEnvironment("dev-a");
		store.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "p1",
			isSecret: true
		});
		store.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: "c1",
			isSecret: true
		});
		store.setCollectionSwaggerSourceUrl(col.id, "http://swagger.test");
		store.setCollectionSwaggerBasicAuth(col.id, "admin", "p1");
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});

		svc.resetToDefaultKey({oldKey: "secret1"});
		const envAfterReset = getVaultDb()
			.prepare("SELECT key, value_enc FROM http_env_var WHERE key=?")
			.get("token") as {key: string; value_enc: string};
		const colAfterReset = getVaultDb()
			.prepare("SELECT key, value_enc FROM http_collection_var WHERE key=?")
			.get("apiKey") as {key: string; value_enc: string};
		assert.equal(envAfterReset.key, "token");
		assert.equal(envAfterReset.value_enc, "");
		assert.equal(colAfterReset.key, "apiKey");
		assert.equal(colAfterReset.value_enc, "");
		assert.equal(store.getCollection(col.id).swaggerBasicPassword, "");

		const col2 = store.createCollection("wipe-http-b");
		const env2 = store.createEnvironment("dev-b");
		store.putEnvVar({
			environmentId: env2.id,
			key: "token2",
			value: "p2",
			isSecret: true
		});
		store.putCollectionVar({
			collectionId: col2.id,
			key: "apiKey2",
			value: "c2",
			isSecret: true
		});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		for (let i = 0; i < 3; i++) {
			assert.throws(() => svc.unlockUserKey({key: "bad", idleTimeout: 30, idleUnit: "minutes"}));
		}
		svc.wipeResetAfterFailures();
		const envAfterWipe = getVaultDb()
			.prepare("SELECT key, value_enc FROM http_env_var WHERE key=?")
			.get("token2") as {key: string; value_enc: string};
		const colAfterWipe = getVaultDb()
			.prepare("SELECT key, value_enc FROM http_collection_var WHERE key=?")
			.get("apiKey2") as {key: string; value_enc: string};
		assert.equal(envAfterWipe.key, "token2");
		assert.equal(envAfterWipe.value_enc, "");
		assert.equal(colAfterWipe.key, "apiKey2");
		assert.equal(colAfterWipe.value_enc, "");
	});

	it("modifyUserKey omit keeps hint; empty string clears; overlong rejects", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		ensureVaultDb();
		svc.setUserKey({
			key: "secret1",
			confirmKey: "secret1",
			idleTimeout: 30,
			idleUnit: "minutes",
			hint: "remember me",
		});
		svc.modifyUserKey({oldKey: "secret1", newKey: "secret2", confirmNewKey: "secret2"});
		assert.equal(svc.getVaultStatus().keyHint, "remember me");
		svc.modifyUserKey({
			oldKey: "secret2",
			newKey: "secret3",
			confirmNewKey: "secret3",
			hint: "",
		});
		assert.equal(svc.getVaultStatus().keyHint, null);
		assert.throws(
			() =>
				svc.modifyUserKey({
					oldKey: "secret3",
					newKey: "secret3",
					confirmNewKey: "secret3",
					hint: "x".repeat(65),
				}),
			/提示|64|长度/
		);
	});
});
