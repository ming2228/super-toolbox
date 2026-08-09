import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cos-acct-"));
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

describe("cosAccountStore", () => {
	it("create + list returns name/customDomain; no secrets in public DTO", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		const customDomain = {
			"example-1250000000": [{name: "cdn.example.com", type: "REST"}]
		};

		const created = store.createCosAccount({
			name: "prod",
			secretId: "AKIDxxx",
			secretKey: "secret-key",
			customDomain
		});

		assert.equal(created.name, "prod");
		assert.deepEqual(created.customDomain, customDomain);
		assert.ok(created.id);
		assert.ok(typeof created.updateAt === "number");
		assert.ok(!("secretId" in created));
		assert.ok(!("secretKey" in created));

		const listed = store.listCosAccounts();
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, created.id);
		assert.deepEqual(listed[0].customDomain, customDomain);
		assert.ok(!("secretId" in listed[0]));
		assert.ok(!("secretKey" in listed[0]));
	});

	it("create without unlock when user key enabled throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();

		assert.throws(
			() =>
				store.createCosAccount({
					name: "locked",
					secretId: "AKID",
					secretKey: "key"
				}),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("getCosAccountSecrets decrypts", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		const customDomain = {
			"bucket-125": [{name: "static.example.com", type: "REST"}]
		};

		const created = store.createCosAccount({
			name: "decrypt-test",
			secretId: "AKIDdecrypt",
			secretKey: "SKdecrypt",
			customDomain
		});

		const secrets = store.getCosAccountSecrets(created.id);
		assert.equal(secrets.secretId, "AKIDdecrypt");
		assert.equal(secrets.secretKey, "SKdecrypt");
		assert.deepEqual(secrets.customDomain, customDomain);
	});

	it("update with empty secretId/secretKey keeps secrets; customDomain updates", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		const created = store.createCosAccount({
			name: "upd",
			secretId: "AKIDkeep",
			secretKey: "SKkeep",
			customDomain: {}
		});

		const newDomain = {
			"new-bucket-125": [{name: "cdn2.example.com", type: "REST"}]
		};

		store.updateCosAccount(created.id, {
			name: "upd-renamed",
			secretId: "",
			secretKey: "",
			customDomain: newDomain
		});

		const listed = store.listCosAccounts().find((c) => c.id === created.id);
		assert.equal(listed?.name, "upd-renamed");
		assert.deepEqual(listed?.customDomain, newDomain);

		const secrets = store.getCosAccountSecrets(created.id);
		assert.equal(secrets.secretId, "AKIDkeep");
		assert.equal(secrets.secretKey, "SKkeep");
		assert.deepEqual(secrets.customDomain, newDomain);
	});

	it("deleteAllCosAccounts empties table", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		store.createCosAccount({name: "a", secretId: "id1", secretKey: "key1"});
		store.createCosAccount({name: "b", secretId: "id2", secretKey: "key2"});
		assert.equal(store.listCosAccounts().length, 2);

		store.deleteAllCosAccounts();
		assert.equal(store.listCosAccounts().length, 0);
	});

	it("list succeeds when vault locked; getCosAccountSecrets throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		const created = store.createCosAccount({
			name: "list-locked",
			secretId: "AKID",
			secretKey: "SK",
			customDomain: {"b-125": [{name: "cdn.example.com", type: "REST"}]}
		});

		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();

		const listed = store.listCosAccounts();
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, created.id);
		assert.equal(listed[0].name, "list-locked");

		assert.throws(
			() => store.getCosAccountSecrets(created.id),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("invalid customDomain on write throws 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/cosAccountStore.js");
		ensureVaultDb();

		assert.throws(
			() =>
				store.createCosAccount({
					name: "bad-domain",
					secretId: "AKID",
					secretKey: "SK",
					customDomain: {"bucket-125": "not-an-array"} as unknown as Record<
						string,
						Array<{name: string; type: string}>
					>
				}),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 400);
				return true;
			}
		);
	});
});
