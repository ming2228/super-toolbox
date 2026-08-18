import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import Fastify from "fastify";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quick-sql-routes-"));
	process.env.SQLITE_DIR = tmp;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

async function buildApp() {
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	ensureVaultDb();
	const {quickSqlRoutes} = await import("../src/routes/quickSql.js");
	const app = Fastify();
	await app.register(quickSqlRoutes, {prefix: "/quickSql"});
	return app;
}

describe("quickSql routes: custom project lifecycle", () => {
	it("creates a custom project, parses DDL into schema, then validates SQL against it", async () => {
		const app = await buildApp();

		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "n", dialect: "mysql", source: "custom"}
		});
		assert.equal(JSON.parse(created.body).code, 200);
		const project = JSON.parse(created.body).result;
		assert.equal(project.source, "custom");
		assert.equal(project.dialect, "mysql");
		assert.deepEqual(project.schema, {tables: []});

		// Validate against a table that doesn't exist yet -> diagnostics reported.
		const missingTable = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/validate`,
			payload: {sql: "SELECT * FROM users"}
		});
		assert.equal(missingTable.statusCode, 200);
		const missingResult = JSON.parse(missingTable.body).result;
		assert.equal(missingResult.ok, false);
		assert.ok(missingResult.diagnostics.some((d: {message: string}) => /表不存在/.test(d.message)));

		// parse-ddl writes the schema onto the custom project.
		const parsed = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/parse-ddl`,
			payload: {ddl: "CREATE TABLE users (id INT NOT NULL, name VARCHAR(50) NOT NULL, PRIMARY KEY (id));"}
		});
		assert.equal(parsed.statusCode, 200);
		const parsedResult = JSON.parse(parsed.body).result;
		assert.equal(parsedResult.schema.tables[0].name, "users");

		// Now validating the same SQL succeeds.
		const nowValid = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/validate`,
			payload: {sql: "SELECT * FROM users"}
		});
		const nowValidResult = JSON.parse(nowValid.body).result;
		assert.equal(nowValidResult.ok, true);

		await app.close();
	});

	it("rejects parse-ddl with empty body as 400", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "n2", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const res = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/parse-ddl`,
			payload: {ddl: ""}
		});
		assert.equal(JSON.parse(res.body).code, 400);

		await app.close();
	});

	it("PUT /projects/:id/schema replaces schema on custom project; GET returns updated detail", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "n3", dialect: "sqlite", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const schema = {
			tables: [
				{
					name: "t",
					comment: "",
					columns: [{name: "id", type: "INTEGER", nullable: false, comment: "", defaultValue: null}],
					primaryKey: ["id"],
					indexes: [],
					foreignKeys: []
				}
			]
		};
		const put = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}/schema`,
			payload: {schema}
		});
		assert.equal(JSON.parse(put.body).code, 200);

		const got = await app.inject({method: "GET", url: `/quickSql/projects/${project.id}`});
		assert.equal(JSON.parse(got.body).result.schema.tables[0].name, "t");

		await app.close();
	});

	it("GET /projects/:id includes a `ddl` string generated from schemaToDdl(schema, dialect)", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "n4", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;
		assert.equal(project.ddl, "\n");

		const parsed = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/parse-ddl`,
			payload: {ddl: "CREATE TABLE users (id INT NOT NULL, name VARCHAR(50) NOT NULL, PRIMARY KEY (id));"}
		});
		assert.match(JSON.parse(parsed.body).result.ddl, /CREATE TABLE `users`/);

		const got = await app.inject({method: "GET", url: `/quickSql/projects/${project.id}`});
		const gotResult = JSON.parse(got.body).result;
		assert.match(gotResult.ddl, /CREATE TABLE `users`/);
		assert.match(gotResult.ddl, /`id` INT NOT NULL/);
		assert.match(gotResult.ddl, /PRIMARY KEY \(`id`\)/);

		await app.close();
	});
});

describe("quickSql routes: folders and snippets tree", () => {
	it("creates folder + snippet under a project, lists tree, updates and deletes", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "tree-p", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const folderRes = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/folders`,
			payload: {parentId: null, name: "folder-a"}
		});
		assert.equal(folderRes.statusCode, 200);
		const folder = JSON.parse(folderRes.body).result;

		const snippetRes = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/snippets`,
			payload: {folderId: folder.id, name: "snippet-a", content: "SELECT 1"}
		});
		const snippet = JSON.parse(snippetRes.body).result;
		assert.equal(snippet.content, "SELECT 1");

		const treeRes = await app.inject({method: "GET", url: `/quickSql/projects/${project.id}/tree`});
		const tree = JSON.parse(treeRes.body).result;
		assert.equal(tree.folders.length, 1);
		assert.equal(tree.snippets.length, 1);

		const renameFolder = await app.inject({
			method: "PUT",
			url: `/quickSql/folders/${folder.id}`,
			payload: {name: "folder-b"}
		});
		assert.equal(JSON.parse(renameFolder.body).result.name, "folder-b");

		const updateSnippet = await app.inject({
			method: "PUT",
			url: `/quickSql/snippets/${snippet.id}`,
			payload: {content: "SELECT 2"}
		});
		assert.equal(JSON.parse(updateSnippet.body).result.content, "SELECT 2");

		const getSnippet = await app.inject({method: "GET", url: `/quickSql/snippets/${snippet.id}`});
		assert.equal(JSON.parse(getSnippet.body).result.content, "SELECT 2");

		const deleteSnippet = await app.inject({method: "DELETE", url: `/quickSql/snippets/${snippet.id}`});
		assert.equal(JSON.parse(deleteSnippet.body).code, 200);

		const deleteFolder = await app.inject({method: "DELETE", url: `/quickSql/folders/${folder.id}`});
		assert.equal(JSON.parse(deleteFolder.body).code, 200);

		await app.close();
	});
});

describe("quickSql routes: project CRUD + active pointer", () => {
	it("lists, deletes projects and tracks active project/snippet", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "active-p", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const list = await app.inject({method: "GET", url: "/quickSql/projects"});
		assert.equal(JSON.parse(list.body).result.length, 1);

		const putActive = await app.inject({
			method: "PUT",
			url: "/quickSql/active",
			payload: {projectId: project.id, snippetId: null}
		});
		assert.equal(JSON.parse(putActive.body).result.projectId, project.id);

		const getActive = await app.inject({method: "GET", url: "/quickSql/active"});
		assert.equal(JSON.parse(getActive.body).result.projectId, project.id);

		const del = await app.inject({method: "DELETE", url: `/quickSql/projects/${project.id}`});
		assert.equal(JSON.parse(del.body).code, 200);

		const getAfterDelete = await app.inject({method: "GET", url: `/quickSql/projects/${project.id}`});
		assert.equal(JSON.parse(getAfterDelete.body).code, 404);

		await app.close();
	});

	it("PUT /projects/:id renames a custom project", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "old-name", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const renamed = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}`,
			payload: {name: "new-name"}
		});
		assert.equal(JSON.parse(renamed.body).code, 200);
		assert.equal(JSON.parse(renamed.body).result.name, "new-name");
	});

	it("PUT /projects/:id rejects a dialect change with 400 and leaves dialect unchanged", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "dialect-locked", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const res = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}`,
			payload: {name: "dialect-locked", dialect: "pgsql"}
		});
		assert.equal(JSON.parse(res.body).code, 400);

		const got = await app.inject({method: "GET", url: `/quickSql/projects/${project.id}`});
		assert.equal(JSON.parse(got.body).result.dialect, "mysql");

		await app.close();
	});
});

describe("quickSql routes: connection projects", () => {
	it("POST /projects with source=connection + sqlite introspects real file and stores schema", async () => {
		const app = await buildApp();
		const dbPath = path.join(tmp, "conn.db");
		const DatabaseCtor = (await import("better-sqlite3")).default;
		const db = new DatabaseCtor(dbPath);
		db.exec(`CREATE TABLE widgets (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`);
		db.close();

		const res = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "conn-1", dialect: "sqlite", source: "connection", sqlitePath: dbPath}
		});
		assert.equal(res.statusCode, 200);
		const body = JSON.parse(res.body);
		assert.equal(body.code, 200);
		assert.equal(body.result.source, "connection");
		assert.equal(body.result.schema.tables[0].name, "widgets");

		await app.close();
	});

	it("POST /projects with source=connection + bad sqlite path fails with 400 and does not insert a project", async () => {
		const app = await buildApp();
		const res = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {
				name: "conn-bad",
				dialect: "sqlite",
				source: "connection",
				sqlitePath: path.join(tmp, "does-not-exist.db")
			}
		});
		assert.equal(JSON.parse(res.body).code, 400);

		const list = await app.inject({method: "GET", url: "/quickSql/projects"});
		assert.equal(JSON.parse(list.body).result.length, 0);

		await app.close();
	});

	it("POST /projects/:id/refresh-schema re-introspects a connection project's sqlite file", async () => {
		const app = await buildApp();
		const dbPath = path.join(tmp, "refresh.db");
		const DatabaseCtor = (await import("better-sqlite3")).default;
		let db = new DatabaseCtor(dbPath);
		db.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY);`);
		db.close();

		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "refresh-p", dialect: "sqlite", source: "connection", sqlitePath: dbPath}
		});
		const project = JSON.parse(created.body).result;
		assert.equal(project.schema.tables.length, 1);

		db = new DatabaseCtor(dbPath);
		db.exec(`CREATE TABLE b (id INTEGER PRIMARY KEY);`);
		db.close();

		const refreshed = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/refresh-schema`
		});
		assert.equal(refreshed.statusCode, 200);
		const refreshedResult = JSON.parse(refreshed.body).result;
		assert.equal(refreshedResult.schema.tables.length, 2);

		await app.close();
	});

	it("refresh-schema on a custom project is rejected with 403", async () => {
		const app = await buildApp();
		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "custom-refresh", dialect: "mysql", source: "custom"}
		});
		const project = JSON.parse(created.body).result;

		const res = await app.inject({
			method: "POST",
			url: `/quickSql/projects/${project.id}/refresh-schema`
		});
		assert.equal(JSON.parse(res.body).code, 403);

		await app.close();
	});

	it("PUT /projects/:id on a connection project rejects a dialect change and still allows editing other fields", async () => {
		const app = await buildApp();
		const dbPath = path.join(tmp, "conn3.db");
		const DatabaseCtor = (await import("better-sqlite3")).default;
		const db = new DatabaseCtor(dbPath);
		db.exec(`CREATE TABLE y (id INTEGER PRIMARY KEY);`);
		db.close();

		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "conn-dialect", dialect: "sqlite", source: "connection", sqlitePath: dbPath}
		});
		const project = JSON.parse(created.body).result;

		const rejected = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}`,
			payload: {name: "conn-dialect", dialect: "mysql"}
		});
		assert.equal(JSON.parse(rejected.body).code, 400);

		const renamed = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}`,
			payload: {name: "conn-dialect-renamed", sqlitePath: dbPath}
		});
		assert.equal(JSON.parse(renamed.body).code, 200);
		assert.equal(JSON.parse(renamed.body).result.name, "conn-dialect-renamed");
		assert.equal(JSON.parse(renamed.body).result.dialect, "sqlite");

		await app.close();
	});

	it("PUT /projects/:id/schema on a connection project is rejected with 403", async () => {
		const app = await buildApp();
		const dbPath = path.join(tmp, "conn2.db");
		const DatabaseCtor = (await import("better-sqlite3")).default;
		const db = new DatabaseCtor(dbPath);
		db.exec(`CREATE TABLE x (id INTEGER PRIMARY KEY);`);
		db.close();

		const created = await app.inject({
			method: "POST",
			url: "/quickSql/projects",
			payload: {name: "conn-schema", dialect: "sqlite", source: "connection", sqlitePath: dbPath}
		});
		const project = JSON.parse(created.body).result;

		const res = await app.inject({
			method: "PUT",
			url: `/quickSql/projects/${project.id}/schema`,
			payload: {schema: {tables: []}}
		});
		assert.equal(JSON.parse(res.body).code, 403);

		await app.close();
	});
});
