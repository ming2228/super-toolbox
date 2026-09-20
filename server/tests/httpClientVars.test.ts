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
	it("collection vars override environment vars of the same name", async () => {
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
		assert.equal(interpolateTemplates("{{baseUrl}}/x", vars), "http://a/x");
	});

	it("collection var can reference an environment var", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars, interpolateTemplates} = await import(
			"../src/utils/httpClientVars.js"
		);
		ensureVaultDb();
		const mall = s.createCollection("mall");
		const admin = s.createCollection("admin");
		const env = s.createEnvironment("test");
		s.putCollectionVar({
			collectionId: mall.id,
			key: "baseUrl",
			value: "{{mallHost}}",
			isSecret: false
		});
		s.putCollectionVar({
			collectionId: admin.id,
			key: "baseUrl",
			value: "{{adminHost}}",
			isSecret: false
		});
		s.putEnvVar({environmentId: env.id, key: "mallHost", value: "http://mall.test", isSecret: false});
		s.putEnvVar({environmentId: env.id, key: "adminHost", value: "http://admin.test", isSecret: false});
		assert.equal(
			interpolateTemplates("{{baseUrl}}/orders", resolveMergedVars(mall.id, env.id)),
			"http://mall.test/orders"
		);
		assert.equal(
			interpolateTemplates("{{baseUrl}}/users", resolveMergedVars(admin.id, env.id)),
			"http://admin.test/users"
		);
	});

	it("collection var can reference env default without selecting an environment", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars, interpolateTemplates} = await import(
			"../src/utils/httpClientVars.js"
		);
		ensureVaultDb();
		const col = s.createCollection("oa");
		s.createEnvironment("test");
		s.replaceEnvVarMatrix([
			{
				key: "oaBaseUrl",
				defaultValue: "https://oa.example",
				values: {}
			}
		]);
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "{{oaBaseUrl}}",
			isSecret: false
		});
		assert.equal(
			interpolateTemplates("{{baseUrl}}/ping", resolveMergedVars(col.id, null)),
			"https://oa.example/ping"
		);
	});

	it("tells the user to pick an environment when a collection var references an env-only key", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("oa");
		const env = s.createEnvironment("test");
		s.putEnvVar({environmentId: env.id, key: "oaBaseUrl", value: "https://oa.example"});
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "{{oaBaseUrl}}",
			isSecret: false
		});
		assert.throws(
			() => resolveMergedVars(col.id, null),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && /oaBaseUrl/.test(e.message) && /选择环境/.test(e.message)
		);
	});

	it("referencedEnvVarNames follows collection vars into env keys", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {referencedEnvVarNames} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("oa");
		const env = s.createEnvironment("test");
		s.putEnvVar({environmentId: env.id, key: "oaBaseUrl", value: "https://oa.example"});
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "{{oaBaseUrl}}",
			isSecret: false
		});
		assert.deepEqual(referencedEnvVarNames(col.id, ["{{baseUrl}}/ping"]), ["oaBaseUrl"]);
		assert.deepEqual(referencedEnvVarNames(col.id, ["https://x/ping"]), []);
	});

	it("environment vars do not resolve collection var names", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "http://collection",
			isSecret: false
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "baseUrl",
			value: "http://env",
			isSecret: false
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "note",
			value: "{{baseUrl}}",
			isSecret: false
		});
		const vars = resolveMergedVars(col.id, env.id);
		assert.equal(vars.baseUrl, "http://collection");
		assert.equal(vars.note, "http://env");
	});

	it("circular variable references throw 400", async () => {
		const {interpolateTemplates} = await import("../src/utils/httpClientVars.js");
		assert.throws(
			() => interpolateTemplates("{{a}}", {a: "{{b}}", b: "{{a}}"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /循环/.test(e.message)
		);
	});

	it("missing template name throws 400", async () => {
		const {interpolateTemplates} = await import("../src/utils/httpClientVars.js");
		assert.throws(
			() => interpolateTemplates("{{nope}}", {}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /nope/.test(e.message)
		);
		assert.equal(interpolateTemplates("@cname", {}), "@cname");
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

	it("list vars return decrypted values and keep ciphertext at rest", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putCollectionVar({
			collectionId: col.id,
			key: "baseUrl",
			value: "http://a"
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token"
		});
		const colVars = s.listCollectionVars(col.id);
		assert.equal(colVars.length, 1);
		assert.equal(colVars[0].key, "baseUrl");
		assert.equal(colVars[0].value, "http://a");
		assert.equal(colVars[0].hasValue, true);
		const envVars = s.listEnvVars(env.id);
		assert.equal(envVars.length, 1);
		assert.equal(envVars[0].key, "token");
		assert.equal(envVars[0].value, "secret-token");
		assert.equal(envVars[0].hasValue, true);
		const envRow = getVaultDb()
			.prepare("SELECT value, value_enc FROM http_env_var WHERE key=?")
			.get("token") as {value: string; value_enc: string};
		const colRow = getVaultDb()
			.prepare("SELECT value, value_enc FROM http_collection_var WHERE key=?")
			.get("baseUrl") as {value: string; value_enc: string};
		assert.equal(envRow.value, "");
		assert.ok(envRow.value_enc.length > 0);
		assert.equal(colRow.value, "");
		assert.ok(colRow.value_enc.length > 0);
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

	it("putEnvVar with empty value overwrites stored ciphertext", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const env = s.createEnvironment("dev");
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: "secret-token"
		});
		s.putEnvVar({
			environmentId: env.id,
			key: "token",
			value: ""
		});
		const listed = s.listEnvVars(env.id);
		assert.equal(listed[0].value, "");
		assert.equal(listed[0].hasValue, false);
		assert.equal(resolveMergedVars(col.id, env.id).token, "");
		const row = getVaultDb()
			.prepare("SELECT value FROM http_env_var WHERE key=?")
			.get("token") as {value: string};
		assert.equal(row.value, "");
	});

	it("putCollectionVar with empty value overwrites stored ciphertext", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		s.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: "col-secret"
		});
		s.putCollectionVar({
			collectionId: col.id,
			key: "apiKey",
			value: ""
		});
		assert.equal(s.listCollectionVars(col.id)[0].value, "");
		assert.equal(resolveMergedVars(col.id, null).apiKey, "");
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

describe("env var schema", () => {
	it("putEnvVar adds the key to every environment as empty string", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const dev = s.createEnvironment("dev");
		const prod = s.createEnvironment("prod");
		s.putEnvVar({environmentId: dev.id, key: "host", value: "http://dev"});
		const prodHost = s.listEnvVars(prod.id).find((v) => v.key === "host");
		assert.equal(prodHost?.value, "");
		assert.equal(s.listEnvVars(dev.id).find((v) => v.key === "host")?.value, "http://dev");
	});

	it("createEnvironment copies existing keys and applies initial values", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const dev = s.createEnvironment("dev");
		s.putEnvVar({environmentId: dev.id, key: "host", value: "http://dev"});
		s.putEnvVar({environmentId: dev.id, key: "token", value: "t1"});
		const staging = s.createEnvironment("staging", [
			{key: "host", value: "http://staging"},
			{key: "region", value: "cn"}
		]);
		const stagingVars = Object.fromEntries(s.listEnvVars(staging.id).map((v) => [v.key, v.value]));
		assert.equal(stagingVars.host, "http://staging");
		assert.equal(stagingVars.token, "");
		assert.equal(stagingVars.region, "cn");
		assert.equal(s.listEnvVars(dev.id).find((v) => v.key === "region")?.value, "");
	});

	it("deleteEnvVar removes the key from every environment", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const dev = s.createEnvironment("dev");
		const prod = s.createEnvironment("prod");
		s.putEnvVar({environmentId: dev.id, key: "host", value: "http://dev"});
		s.putEnvVar({environmentId: prod.id, key: "host", value: "http://prod"});
		s.deleteEnvVar(dev.id, "host");
		assert.equal(s.listEnvVars(dev.id).length, 0);
		assert.equal(s.listEnvVars(prod.id).length, 0);
	});

	it("replaceEnvVarMatrix saves per-env values and drops removed keys", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const dev = s.createEnvironment("dev");
		const prod = s.createEnvironment("prod");
		s.putEnvVar({environmentId: dev.id, key: "host", value: "http://dev"});
		s.putEnvVar({environmentId: dev.id, key: "gone", value: "x"});
		const matrix = s.replaceEnvVarMatrix([
			{
				key: "host",
				values: {[dev.id]: "http://dev2", [prod.id]: "http://prod"}
			},
			{key: "token", values: {[dev.id]: "abc"}}
		]);
		assert.deepEqual(matrix.keys, ["host", "token"]);
		assert.equal(matrix.environments.find((e) => e.id === prod.id)?.values.token, "");
		assert.equal(matrix.environments.find((e) => e.id === prod.id)?.values.host, "http://prod");
		assert.equal(s.listEnvVars(dev.id).find((v) => v.key === "gone"), undefined);
	});

	it("replaceEnvVarMatrix stores a default value per key", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		ensureVaultDb();
		const dev = s.createEnvironment("dev");
		const prod = s.createEnvironment("prod");
		const matrix = s.replaceEnvVarMatrix([
			{
				key: "host",
				defaultValue: "http://default",
				values: {[dev.id]: "http://dev", [prod.id]: ""}
			}
		]);
		assert.equal(matrix.defaults.host, "http://default");
		assert.equal(matrix.environments.find((e) => e.id === prod.id)?.values.host, "");
	});

	it("resolveMergedVars falls back to the key default when an env value is empty", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const s = await import("../src/utils/httpClientStore.js");
		const {resolveMergedVars} = await import("../src/utils/httpClientVars.js");
		ensureVaultDb();
		const col = s.createCollection("shop");
		const dev = s.createEnvironment("dev");
		const prod = s.createEnvironment("prod");
		s.replaceEnvVarMatrix([
			{
				key: "host",
				defaultValue: "http://default",
				values: {[dev.id]: "http://dev", [prod.id]: ""}
			}
		]);
		assert.equal(resolveMergedVars(col.id, dev.id).host, "http://dev");
		assert.equal(resolveMergedVars(col.id, prod.id).host, "http://default");
	});
});

