import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quick-sql-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("sqlProjectStore custom projects", () => {
	it("createCustomProject lists without schema; get returns empty tables", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const created = store.createCustomProject({name: "练习", dialect: "mysql"});
		assert.equal(created.name, "练习");
		assert.equal(created.dialect, "mysql");
		assert.equal(created.source, "custom");
		assert.deepEqual(created.schema, {tables: []});
		const listed = store.listProjects();
		assert.equal(listed.length, 1);
		assert.ok(!("schema" in listed[0]));
		assert.equal(store.getProject(created.id).schema.tables.length, 0);
	});

	it("rejects duplicate project name with statusCode 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		store.createCustomProject({name: "A", dialect: "sqlite"});
		assert.throws(
			() => store.createCustomProject({name: "A", dialect: "pgsql"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && /已存在/.test(e.message)
		);
	});

	it("putCustomSchema rejects connection-less custom only after source is custom; empty name 400", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		assert.throws(
			() => store.createCustomProject({name: "  ", dialect: "mysql"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		const p = store.createCustomProject({name: "s", dialect: "mysql"});
		const schema = {
			tables: [
				{
					name: "t",
					comment: "",
					columns: [{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null}],
					primaryKey: ["id"],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const updated = store.putCustomSchema(p.id, schema);
		assert.equal(updated.schema.tables[0].name, "t");
	});

	it("remembers active project and snippet ids", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		assert.deepEqual(store.getQuickSqlActive(), {projectId: null, snippetId: null});
		const p = store.createCustomProject({name: "p", dialect: "mysql"});
		store.setQuickSqlActive({projectId: p.id, snippetId: null});
		assert.equal(store.getQuickSqlActive().projectId, p.id);
	});
});

describe("sqlProjectStore connection projects", () => {
	it("createConnectionProject encrypts password; list omits secrets", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const schema = {tables: []};
		const p = store.createConnectionProject(
			{name: "live", dialect: "sqlite", sqlitePath: "/tmp/x.db", password: "secret"},
			schema
		);
		assert.equal(p.source, "connection");
		const listed = store.listProjects()[0];
		assert.ok(!("password" in listed));
		assert.throws(
			() => store.putCustomSchema(p.id, schema),
			(e: Error & {statusCode?: number}) => e.statusCode === 403
		);
		assert.equal(store.getConnectionSecrets(p.id).password, "secret");
		store.clearSqlProjectSecrets();
		assert.equal(store.getConnectionSecrets(p.id).password, "");
		assert.equal(store.getProject(p.id).name, "live");
	});

	it("createConnectionProject defaults ports and requires host/dbName for mysql/pgsql", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const schema = {tables: []};
		assert.throws(
			() => store.createConnectionProject({name: "no-host", dialect: "mysql"}, schema),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		const mysqlProject = store.createConnectionProject(
			{name: "mysql-a", dialect: "mysql", host: "127.0.0.1", dbName: "app", username: "root", password: "pw"},
			schema
		);
		assert.equal(mysqlProject.port, 3306);
		const pgProject = store.createConnectionProject(
			{name: "pg-a", dialect: "pgsql", host: "127.0.0.1", dbName: "app", password: "pw"},
			schema
		);
		assert.equal(pgProject.port, 5432);
		assert.throws(
			() => store.createConnectionProject({name: "sqlite-no-path", dialect: "sqlite"}, schema),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});

	it("updateConnection keeps password when empty; replaces when provided", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const p = store.createConnectionProject(
			{name: "conn-a", dialect: "sqlite", sqlitePath: "/tmp/a.db", username: "u1", password: "pw1"},
			{tables: []}
		);
		store.updateConnection(p.id, {name: "conn-a", dialect: "sqlite", sqlitePath: "/tmp/a.db"});
		assert.equal(store.getConnectionSecrets(p.id).password, "pw1");
		store.updateConnection(p.id, {name: "conn-a", dialect: "sqlite", sqlitePath: "/tmp/a.db", password: "pw2"});
		assert.equal(store.getConnectionSecrets(p.id).password, "pw2");
		assert.equal(store.getConnectionSecrets(p.id).username, "u1");
	});

	it("updateConnection rejects custom projects with 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const custom = store.createCustomProject({name: "custom-a", dialect: "mysql"});
		assert.throws(
			() => store.updateConnection(custom.id, {name: "custom-a", dialect: "mysql", host: "h", dbName: "d"}),
			(e: Error & {statusCode?: number}) => e.statusCode === 403
		);
	});

	it("replaceConnectionSchema only allowed for connection source; custom project 403", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const conn = store.createConnectionProject(
			{name: "conn-b", dialect: "sqlite", sqlitePath: "/tmp/b.db"},
			{tables: []}
		);
		const schema = {
			tables: [
				{
					name: "t",
					comment: "",
					columns: [{name: "id", type: "INT", nullable: false, comment: "", defaultValue: null}],
					primaryKey: ["id"],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const replaced = store.replaceConnectionSchema(conn.id, schema);
		assert.equal(replaced.schema.tables[0].name, "t");

		const custom = store.createCustomProject({name: "custom-b", dialect: "mysql"});
		assert.throws(
			() => store.replaceConnectionSchema(custom.id, schema),
			(e: Error & {statusCode?: number}) => e.statusCode === 403
		);
	});

	it("reencryptAllSqlProjectSecrets re-encrypts connection secrets and leaves custom rows untouched", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/sqlProjectStore.js");
		ensureVaultDb();
		const conn = store.createConnectionProject(
			{name: "conn-rotate", dialect: "sqlite", sqlitePath: "/tmp/c.db", username: "u", password: "p1"},
			{tables: []}
		);
		store.createCustomProject({name: "custom-rotate", dialect: "mysql"});

		const {resolveActiveKeyMaterial} = await import("../src/utils/vaultService.js");
		store.reencryptAllSqlProjectSecrets(resolveActiveKeyMaterial(), "new-key");

		const {getVaultDb} = await import("../src/utils/vaultDb.js");
		const {vaultDecrypt} = await import("../src/utils/vaultCrypto.js");
		const row = getVaultDb()
			.prepare(`SELECT password_enc FROM sql_project WHERE id = ?`)
			.get(conn.id) as {password_enc: string};
		assert.equal(vaultDecrypt(row.password_enc, "new-key"), "p1");
	});
});
