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
