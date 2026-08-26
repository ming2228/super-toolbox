import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type {ShareInner} from "../src/utils/dataShareTypes.ts";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-share-import-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function emptyInner(overrides: Partial<ShareInner> = {}): ShareInner {
	return {
		exportedAt: "2026-01-01T00:00:00.000Z",
		categories: ["json"],
		jsonEdit: [],
		sqlProjects: [],
		redis: [],
		cos: [],
		mysql: [],
		...overrides,
	};
}

describe("previewShareInner + commitShareInner", () => {
	it("preview marks same json name as conflict; skip leaves local content", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {previewShareInner, commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		const preview = previewShareInner(inner);
		assert.equal(preview.length, 1);
		assert.equal(preview[0].kind, "json");
		assert.equal(preview[0].sourceId, "src-json-1");
		assert.equal(preview[0].name, "a.json");
		assert.equal(preview[0].conflict, true);

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "skip"}]);
		const got = jsonEdit.getJsonEditFile(local.id);
		assert.equal(got.jsonText, '{"old":true}');
		assert.equal(jsonEdit.listJsonEditFiles().length, 1);
	});

	it("overwrite replaces jsonText and keeps the local id", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "overwrite"}]);
		const got = jsonEdit.getJsonEditFile(local.id);
		assert.equal(got.id, local.id);
		assert.equal(got.jsonText, '{"imported":true}');
		assert.equal(jsonEdit.listJsonEditFiles().length, 1);
	});

	it("rename with suffix bak keeps a.json and adds a.json-bak", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [{id: "src-json-1", name: "a.json", jsonText: '{"imported":true}'}],
		});

		commitShareInner(inner, [{kind: "json", sourceId: "src-json-1", action: "rename", suffix: "bak"}]);
		const listed = jsonEdit.listJsonEditFiles().map((f) => f.name).sort();
		assert.deepEqual(listed, ["a.json", "a.json-bak"]);
		const renamed = jsonEdit.listJsonEditFiles().find((f) => f.name === "a.json-bak")!;
		assert.equal(jsonEdit.getJsonEditFile(renamed.id).jsonText, '{"imported":true}');
		assert.notEqual(renamed.id, "local-json-id");
		assert.notEqual(renamed.id, "src-json-1");
	});

	it("two renames to the same name throw and roll back json count", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const jsonEdit = await import("../src/utils/jsonEditStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		jsonEdit.createJsonEditFile({
			id: "local-json-id",
			name: "a.json",
			jsonText: '{"old":true}',
		});
		const inner = emptyInner({
			jsonEdit: [
				{id: "src-json-1", name: "a.json", jsonText: '{"one":1}'},
				{id: "src-json-2", name: "a.json", jsonText: '{"two":2}'},
			],
		});
		const before = jsonEdit.listJsonEditFiles().length;

		assert.throws(
			() =>
				commitShareInner(inner, [
					{kind: "json", sourceId: "src-json-1", action: "rename", suffix: "bak"},
					{kind: "json", sourceId: "src-json-2", action: "rename", suffix: "bak"},
				])
		);
		assert.equal(jsonEdit.listJsonEditFiles().length, before);
		assert.equal(jsonEdit.getJsonEditFile("local-json-id").jsonText, '{"old":true}');
	});

	it("redis import re-encrypts with device key and decrypts via getRedisAccountForConnect", async () => {
		const {ensureVaultDb, getVaultDb} = await import("../src/utils/vaultDb.js");
		const redis = await import("../src/utils/redisAccountStore.js");
		const {vaultEncrypt} = await import("../src/utils/vaultCrypto.js");
		const {getDeviceKeyMaterial} = await import("../src/utils/deviceKey.js");
		const {previewShareInner, commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const password = "secret-pass";
		const sourceCipher = vaultEncrypt(password, getDeviceKeyMaterial());
		const inner = emptyInner({
			categories: ["redis"],
			redis: [
				{
					id: "src-redis-1",
					name: "imported-redis",
					host: "127.0.0.1",
					port: 6379,
					db: 0,
					tls: false,
					username: "redis-user",
					password,
				},
			],
		});

		const preview = previewShareInner(inner);
		assert.equal(preview[0].conflict, false);
		assert.equal(preview[0].kind, "redis");

		commitShareInner(inner, [{kind: "redis", sourceId: "src-redis-1", action: "create"}]);
		const listed = redis.listRedisAccounts();
		assert.equal(listed.length, 1);
		const conn = redis.getRedisAccountForConnect(listed[0].id);
		assert.equal(conn.password, password);
		assert.equal(conn.username, "redis-user");
		const row = getVaultDb()
			.prepare(`SELECT password_enc FROM redis_account WHERE id = ?`)
			.get(listed[0].id) as {password_enc: string};
		assert.notEqual(row.password_enc, password);
		assert.notEqual(row.password_enc, sourceCipher);
	});

	it("redis overwrite of same-named account applies empty imported secrets", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const redis = await import("../src/utils/redisAccountStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = redis.createRedisAccount({
			name: "shared-redis",
			host: "127.0.0.1",
			port: 6379,
			username: "local-user",
			password: "local-pass",
		});
		const inner = emptyInner({
			categories: ["redis"],
			redis: [
				{
					id: "src-redis-1",
					name: "shared-redis",
					host: "10.0.0.1",
					port: 6380,
					db: 1,
					tls: false,
					username: "",
					password: "",
				},
			],
		});

		commitShareInner(inner, [{kind: "redis", sourceId: "src-redis-1", action: "overwrite"}]);
		const conn = redis.getRedisAccountForConnect(local.id);
		assert.equal(conn.id, local.id);
		assert.equal(conn.username, "");
		assert.equal(conn.password, "");
		assert.equal(conn.host, "10.0.0.1");
		assert.equal(conn.port, 6380);
	});

	it("cos overwrite of same-named account applies empty imported secrets", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const cos = await import("../src/utils/cosAccountStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = cos.createCosAccount({
			name: "shared-cos",
			secretId: "AKID-local",
			secretKey: "local-key",
		});
		const inner = emptyInner({
			categories: ["cos"],
			cos: [
				{
					id: "src-cos-1",
					name: "shared-cos",
					secretId: "",
					secretKey: "",
					customDomain: "{}",
				},
			],
		});

		commitShareInner(inner, [{kind: "cos", sourceId: "src-cos-1", action: "overwrite"}]);
		const secrets = cos.getCosAccountSecrets(local.id);
		assert.equal(secrets.secretId, "");
		assert.equal(secrets.secretKey, "");
		assert.equal(cos.listCosAccounts()[0].id, local.id);
	});

	it("sql overwrite with invalid dialect throws and leaves local connection unchanged", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const sql = await import("../src/utils/sqlProjectStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = sql.createConnectionProject(
			{
				name: "shared-sql",
				dialect: "mysql",
				host: "127.0.0.1",
				dbName: "app",
				username: "root",
				password: "pw",
			},
			{tables: []}
		);
		const inner = emptyInner({
			categories: ["sql"],
			sqlProjects: [
				{
					id: "src-sql-1",
					name: "shared-sql",
					dialect: "oracle",
					source: "connection",
					schemaJson: JSON.stringify({tables: []}),
					host: "evil.example",
					port: 1234,
					dbName: "hacked",
					sqlitePath: null,
					username: "x",
					password: "y",
					folders: [],
					snippets: [],
				},
			],
		});

		assert.throws(
			() => commitShareInner(inner, [{kind: "sql", sourceId: "src-sql-1", action: "overwrite"}]),
			(err: Error & {statusCode?: number}) => {
				assert.equal(err.message, "不支持的数据库类型");
				assert.equal(err.statusCode, 400);
				return true;
			}
		);
		const after = sql.getProject(local.id);
		assert.equal(after.id, local.id);
		assert.equal(after.dialect, "mysql");
		assert.equal(after.host, "127.0.0.1");
		assert.equal(after.dbName, "app");
		assert.equal(sql.getConnectionSecrets(local.id).password, "pw");
	});

	it("sql overwrite with missing host or sqlite path throws and leaves local connection unchanged", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const sql = await import("../src/utils/sqlProjectStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const mysqlLocal = sql.createConnectionProject(
			{
				name: "shared-mysql",
				dialect: "mysql",
				host: "127.0.0.1",
				dbName: "app",
				username: "root",
				password: "mysql-pw",
			},
			{tables: []}
		);
		const sqliteLocal = sql.createConnectionProject(
			{
				name: "shared-sqlite",
				dialect: "sqlite",
				sqlitePath: "/tmp/local.db",
				username: "u",
				password: "sqlite-pw",
			},
			{tables: []}
		);

		const missingHost = emptyInner({
			categories: ["sql"],
			sqlProjects: [
				{
					id: "src-sql-mysql",
					name: "shared-mysql",
					dialect: "mysql",
					source: "connection",
					schemaJson: JSON.stringify({tables: []}),
					host: "",
					port: 3306,
					dbName: "imported",
					sqlitePath: null,
					username: "x",
					password: "y",
					folders: [],
					snippets: [],
				},
			],
		});
		assert.throws(
			() =>
				commitShareInner(missingHost, [
					{kind: "sql", sourceId: "src-sql-mysql", action: "overwrite"},
				]),
			(err: Error & {statusCode?: number}) => {
				assert.equal(err.message, "需要提供主机地址");
				assert.equal(err.statusCode, 400);
				return true;
			}
		);

		const missingSqlite = emptyInner({
			categories: ["sql"],
			sqlProjects: [
				{
					id: "src-sql-sqlite",
					name: "shared-sqlite",
					dialect: "sqlite",
					source: "connection",
					schemaJson: JSON.stringify({tables: []}),
					host: null,
					port: null,
					dbName: null,
					sqlitePath: "",
					username: "x",
					password: "y",
					folders: [],
					snippets: [],
				},
			],
		});
		assert.throws(
			() =>
				commitShareInner(missingSqlite, [
					{kind: "sql", sourceId: "src-sql-sqlite", action: "overwrite"},
				]),
			(err: Error & {statusCode?: number}) => {
				assert.equal(err.message, "sqlite 数据库需要提供文件路径");
				assert.equal(err.statusCode, 400);
				return true;
			}
		);

		const mysqlAfter = sql.getProject(mysqlLocal.id);
		assert.equal(mysqlAfter.host, "127.0.0.1");
		assert.equal(mysqlAfter.dbName, "app");
		assert.equal(sql.getConnectionSecrets(mysqlLocal.id).password, "mysql-pw");
		const sqliteAfter = sql.getProject(sqliteLocal.id);
		assert.equal(sqliteAfter.sqlitePath, "/tmp/local.db");
		assert.equal(sql.getConnectionSecrets(sqliteLocal.id).password, "sqlite-pw");
	});

	it("sql create imports a connection project with remapped folder and snippet ids", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const sql = await import("../src/utils/sqlProjectStore.js");
		const tree = await import("../src/utils/sqlTreeStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const schema = {tables: [{name: "users", comment: "", columns: [], primaryKey: [], indexes: [], foreignKeys: []}]};
		const inner = emptyInner({
			categories: ["sql"],
			sqlProjects: [
				{
					id: "src-sql-1",
					name: "imported-sql",
					dialect: "mysql",
					source: "connection",
					schemaJson: JSON.stringify(schema),
					host: "10.0.0.2",
					port: 3306,
					dbName: "imported_db",
					sqlitePath: null,
					username: "import-user",
					password: "import-pass",
					folders: [{id: "src-folder-1", parentId: null, name: "queries", sortOrder: 0}],
					snippets: [
						{
							id: "src-snippet-1",
							folderId: "src-folder-1",
							name: "select-users",
							content: "SELECT * FROM users",
							sortOrder: 0,
						},
					],
				},
			],
		});

		commitShareInner(inner, [{kind: "sql", sourceId: "src-sql-1", action: "create"}]);
		const listed = sql.listProjects();
		assert.equal(listed.length, 1);
		assert.notEqual(listed[0].id, "src-sql-1");
		const project = sql.getProject(listed[0].id);
		assert.equal(project.name, "imported-sql");
		assert.equal(project.source, "connection");
		assert.equal(project.host, "10.0.0.2");
		assert.equal(project.dbName, "imported_db");
		assert.deepEqual(
			project.schema.tables.map((t) => t.name),
			["users"]
		);
		const secrets = sql.getConnectionSecrets(listed[0].id);
		assert.equal(secrets.username, "import-user");
		assert.equal(secrets.password, "import-pass");

		const imported = tree.listTree(listed[0].id);
		assert.equal(imported.folders.length, 1);
		assert.equal(imported.folders[0].name, "queries");
		assert.notEqual(imported.folders[0].id, "src-folder-1");
		assert.equal(imported.snippets.length, 1);
		assert.equal(imported.snippets[0].name, "select-users");
		assert.notEqual(imported.snippets[0].id, "src-snippet-1");
		assert.equal(imported.snippets[0].folderId, imported.folders[0].id);
		assert.equal(tree.getSnippet(imported.snippets[0].id).content, "SELECT * FROM users");
	});

	it("sql overwrite keeps local id and replaces tree, schema, and secrets", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const sql = await import("../src/utils/sqlProjectStore.js");
		const tree = await import("../src/utils/sqlTreeStore.js");
		const {commitShareInner} = await import("../src/utils/dataShareImport.js");
		ensureVaultDb();

		const local = sql.createConnectionProject(
			{
				name: "shared-sql",
				dialect: "mysql",
				host: "127.0.0.1",
				dbName: "old_db",
				username: "old-user",
				password: "old-pass",
			},
			{tables: []}
		);
		const oldFolder = tree.createFolder({projectId: local.id, parentId: null, name: "old-folder"});
		tree.createSnippet({
			projectId: local.id,
			folderId: oldFolder.id,
			name: "old-snippet",
			content: "SELECT old",
		});

		const schema = {tables: [{name: "orders", comment: "", columns: [], primaryKey: [], indexes: [], foreignKeys: []}]};
		const inner = emptyInner({
			categories: ["sql"],
			sqlProjects: [
				{
					id: "src-sql-1",
					name: "shared-sql",
					dialect: "mysql",
					source: "connection",
					schemaJson: JSON.stringify(schema),
					host: "10.0.0.9",
					port: 3306,
					dbName: "new_db",
					sqlitePath: null,
					username: "new-user",
					password: "new-pass",
					folders: [{id: "src-folder-1", parentId: null, name: "new-folder", sortOrder: 0}],
					snippets: [
						{
							id: "src-snippet-1",
							folderId: "src-folder-1",
							name: "new-snippet",
							content: "SELECT new",
							sortOrder: 0,
						},
					],
				},
			],
		});

		commitShareInner(inner, [{kind: "sql", sourceId: "src-sql-1", action: "overwrite"}]);
		assert.equal(sql.listProjects().length, 1);
		const after = sql.getProject(local.id);
		assert.equal(after.id, local.id);
		assert.equal(after.host, "10.0.0.9");
		assert.equal(after.dbName, "new_db");
		assert.deepEqual(
			after.schema.tables.map((t) => t.name),
			["orders"]
		);
		const secrets = sql.getConnectionSecrets(local.id);
		assert.equal(secrets.username, "new-user");
		assert.equal(secrets.password, "new-pass");

		const imported = tree.listTree(local.id);
		assert.equal(imported.folders.length, 1);
		assert.equal(imported.folders[0].name, "new-folder");
		assert.notEqual(imported.folders[0].id, "src-folder-1");
		assert.notEqual(imported.folders[0].id, oldFolder.id);
		assert.equal(imported.snippets.length, 1);
		assert.equal(imported.snippets[0].name, "new-snippet");
		assert.notEqual(imported.snippets[0].id, "src-snippet-1");
		assert.equal(imported.snippets[0].folderId, imported.folders[0].id);
		assert.equal(tree.getSnippet(imported.snippets[0].id).content, "SELECT new");
	});
});
