import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-vars-"));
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

describe("httpClientVars", () => {
	it("environment vars override collection vars", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars, interpolateTemplates} = await import(
			"../src/utils/httpClientVars.js"
		);
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "http://a",
			isSecret: false
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "baseUrl",
			value: "http://b",
			isSecret: false
		});
		const vars = resolveMergedVars(col.id, env.id);
		assert.equal(interpolateTemplates("{{baseUrl}}/x", vars), "http://b/x");
	});

	it("missing template name throws 400", async () => {
		const {interpolateTemplates} = await import("../src/utils/httpClientVars.js");
		assert.throws(
			() => interpolateTemplates("{{nope}}", {}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /nope/.test(e.message)
		);
	});

	it("secret env var requires unlock to resolve", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token",
			isSecret: true
		});
		const vars = resolveMergedVars(col.id, env.id);
		assert.equal(vars.token, "secret-token");
		const row = getVaultDb()
			.prepare("SELECT value_enc, value FROM http_env_var WHERE key=?")
			.get("token") as {value_enc: string; value: string};
		assert.ok(row.value_enc.length > 0);
		assert.equal(row.value, "");
	});

	it("list vars omit secret plaintext and expose hasValue", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "http://a",
			isSecret: false
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token",
			isSecret: true
		});
		const colVars = s.listCollectionVars(col.id);
		assert.equal(colVars.length, 1);
		assert.equal(colVars[0].key, "baseUrl");
		assert.equal(colVars[0].isSecret, false);
		assert.equal(colVars[0].hasValue, true);
		assert.equal(colVars[0].value, "http://a");
		const envVars = s.listEnvVars(env.id);
		assert.equal(envVars.length, 1);
		assert.equal(envVars[0].key, "token");
		assert.equal(envVars[0].isSecret, true);
		assert.equal(envVars[0].hasValue, true);
		assert.ok(!("value" in envVars[0]) || envVars[0].value === undefined || envVars[0].value === "");
	});

	it("resolveMergedVars without unlock when user key enabled throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token",
			isSecret: true
		});
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		assert.throws(
			() => resolveMergedVars(col.id, env.id),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("put secret env var without unlock when user key enabled throws 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const svc = await import("../src/utils/vaultService.js");
		const {clearVaultSession} = await import("../src/utils/vaultSession.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const env = s.createEnvironment("dev");
		svc.setUserKey({key: "secret1", confirmKey: "secret1", idleTimeout: 30, idleUnit: "minutes"});
		clearVaultSession();
		assert.throws(
			() =>
				s.putEnvVar({
					environmentId: env.id,
					key: "token",
					value: "secret-token",
					isSecret: true
				}),
			(err: Error) => {
				assert.equal((err as {statusCode?: number}).statusCode, 403);
				return true;
			}
		);
	});

	it("putEnvVar with isSecret true and empty value keeps existing value_enc", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token",
			isSecret: true
		});
		const before = getVaultDb()
			.prepare("SELECT value_enc FROM http_env_var WHERE key=?")
			.get("token") as {value_enc: string};
		assert.ok(before.value_enc.length > 0);
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "",
			isSecret: true
		});
		const after = getVaultDb()
			.prepare("SELECT value_enc FROM http_env_var WHERE key=?")
			.get("token") as {value_enc: string};
		assert.equal(after.value_enc, before.value_enc);
		const listed = s.listEnvVars(env.id);
		assert.equal(listed[0].hasValue, true);
		assert.equal(resolveMergedVars(col.id, env.id).token, "secret-token");
	});

	it("putCollectionVar with isSecret true and empty value keeps existing value_enc", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: "col-secret",
			isSecret: true
		});
		const before = getVaultDb()
			.prepare("SELECT value_enc FROM http_collection_var WHERE key=?")
			.get("apiKey") as {value_enc: string};
		assert.ok(before.value_enc.length > 0);
		s.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: "",
			isSecret: true
		});
		const after = getVaultDb()
			.prepare("SELECT value_enc FROM http_collection_var WHERE key=?")
			.get("apiKey") as {value_enc: string};
		assert.equal(after.value_enc, before.value_enc);
		assert.equal(resolveMergedVars(col.id, null).apiKey, "col-secret");
	});

	it("deleteEnvVar removes the row", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const env = s.createEnvironment("dev");
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token",
			isSecret: true
		});
		assert.equal(s.listEnvVars(env.id).length, 1);
		s.deleteEnvVar(env.id, "token");
		assert.equal(s.listEnvVars(env.id).length, 0);
	});
});
