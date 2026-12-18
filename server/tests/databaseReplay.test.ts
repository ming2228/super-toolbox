import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import Fastify from "fastify";
import {databaseManagerRoutes} from "../src/routes/databaseManager.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";

// Opt in on machines with a local MySQL installation. Never use the configured service or user vault.
test("replays only the selected SQL after both rows and session expire", {
	skip: process.env.NODE_TOOLS_TEST_MYSQL !== "1", timeout: 60_000
}, async t => {
	const dir = await mkdtemp(join(tmpdir(), "nt-replay-"));
	const previous = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = dir;
	const app = Fastify();
	let child: ReturnType<typeof spawn> | undefined;
	t.after(async () => {
		await app.close();
		closeVaultDb();
		if (previous === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previous;
		if (child?.pid && child.exitCode === null && !child.signalCode) {
			const exited = once(child, "exit");
			child.kill();
			await exited;
		}
		await rm(dir, {recursive: true, force: true});
	});
	const data = "--datadir=" + join(dir, "db");
	const password = randomUUID();
	execFileSync("mysqld", ["--no-defaults", "--initialize-insecure", data, "--log-error=" + join(dir, "init.log")], {cwd: dir});
	const init = join(dir, "seed.sql");
	await writeFile(init, [
		"ALTER USER 'root'@'localhost' IDENTIFIED BY '" + password + "';",
		"CREATE DATABASE fixture;",
		"CREATE TABLE fixture.items(id INT PRIMARY KEY);",
		"INSERT INTO fixture.items WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<602) SELECT n FROM seq;"
	].join("\n"), {mode: 0o600});
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>(resolve => probe.close(() => resolve()));
	const socket = join(dir, "mysql.sock");
	child = spawn("mysqld", ["--no-defaults", data, "--bind-address=127.0.0.1", "--mysqlx=OFF",
		"--port=" + address.port, "--socket=" + socket, "--pid-file=" + join(dir, "mysql.pid"), "--init-file=" + init],
		{cwd: dir, stdio: ["ignore", "ignore", "inherit"]});
	const run = (sql: string) => execFileSync("mysql", ["--no-defaults", "--socket=" + socket, "-uroot", "-e", sql],
		{env: {...process.env, MYSQL_PWD: password}, stdio: "ignore"});
	for (let i = 0; ; i++) {
		try { run("SELECT 1 FROM fixture.items"); break; }
		catch (error) {
			if (i >= 100 || child.exitCode !== null) throw error;
			await delay(100);
		}
	}
	await app.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	const post = async (path: string, payload: object, code = 200) => {
		const response = (await app.inject({method: "POST", url: "/databaseManager/connections" + path,
			headers: {"x-node-tools-database": "1"}, payload})).json();
		assert.equal(response.code, code, response.message);
		return response.result;
	};
	const {id} = await post("", {name: "Test", host: "127.0.0.1", port: address.port, user: "root", password});
	const session = "a".repeat(32);
	const base = "/" + id + "/query";
	const sql = "SELECT id FROM items ORDER BY id";
	const manual = sql + " LIMIT 550 OFFSET 10";
	const {batchId, results} = await post(base, {session, database: "fixture", sql: sql + "; " + manual});
	const url = base + "/results/" + batchId;
	const input = (index: number, page: number) => ({session, index, page, sql: results[index].sql, replayToken: results[index].replayToken});
	assert.equal(results[0].sql, sql, results[0].error);
	assert.equal(results[1].sql, manual, results[1].error);
	const secondPage = await post(url, input(0, 2));
	assert.deepEqual(secondPage.columns, ["id"]);
	assert.deepEqual(secondPage.rowSource.schema.primaryKey, ["id"]);
	assert.deepEqual(secondPage.rows[0], ["501"]);
	await post(url + "/refresh", {...input(0, 1), sql: "SELECT 42"}, 409);
	await post(url + "/refresh", {...input(0, 1), index: 1}, 409);
	const dependent = await post(base, {session: "b".repeat(32), database: "fixture", sql: "SET @v = 42; SELECT @v"});
	assert.ok(dependent.results[1].replayToken);
	const pageSession = "c".repeat(32);
	const another = await post(base, {session: pageSession, database: "fixture", sql});
	run("DELETE FROM fixture.items WHERE id=1");
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + 3600_000);
	await delay(5200); // Allow the workbench's five-second sweep to close idle connections.
	const reconnectedPage = await post(base + "/results/" + another.batchId, {
		session: pageSession, sql, index: 0, page: 2, replayToken: another.results[0].replayToken
	});
	assert.deepEqual(reconnectedPage.rows[0], ["502"]);
	const refreshed = await post(url + "/refresh", input(0, 2));
	assert.equal(refreshed.page, 2);
	assert.equal(refreshed.result.rowSource.table, "items");
	assert.deepEqual(refreshed.result.rows[0], ["502"]);
	assert.equal(refreshed.result.replayToken, results[0].replayToken);
	assert.deepEqual((await post(url, input(0, 1))).rows[0], ["2"]);
	const limited = await post(url + "/refresh", input(1, 2));
	assert.equal(limited.result.sql, manual);
	assert.equal(limited.result.rows.length, 50);
	assert.deepEqual(limited.result.rows[0], ["512"]);
	await post(base + "/results/" + dependent.batchId + "/refresh", {session: "b".repeat(32), index: 1, page: 1,
		sql: dependent.results[1].sql, replayToken: dependent.results[1].replayToken}, 409);

	// Use a separate table so the replay assertions above are independent of mutations.
	run("CREATE TABLE fixture.entries (a INT, b INT, title VARCHAR(50), PRIMARY KEY (b,a)); " +
		"INSERT INTO fixture.entries VALUES (1,2,'one'),(2,1,'two')");
	const select = "SELECT title AS label, a, b FROM entries ORDER BY a";
	const query = async (sql: string, connection = id) =>
		(await post("/" + connection + "/query", {session, database: "fixture", sql})).results[0];
	const remove = "/" + id + "/query/delete-row";
	const first = await query(select);
	assert.deepEqual(first.rowSource.schema.columns.map((c: {name: string}) => c.name), ["title","a","b"]);
	assert.deepEqual(first.rowSource.schema.primaryKey, ["b","a"]);
	await post("/" + id + "/cell-edits", {session, apply: true, rows: [{editId: first.editIds[0], changes: [{column: 0, value: "updated"}]}]});
	const updated = await query(select);
	assert.equal(updated.rows[0][0], "updated");
	const editId = updated.editIds[0];
	await post(remove, {session: pageSession, editId}, 409);
	run("UPDATE fixture.entries SET title='changed' WHERE a=1");
	await post(remove, {session, editId}, 409);
	const freshId = (await query(select)).editIds[0];
	assert.equal((await post(remove, {session, editId: freshId})).pendingTransaction, false);
	await post(remove, {session, editId: freshId}, 409);
	assert.deepEqual((await query(select)).rows, [["two","2","1"]]);
	assert.equal((await query("SELECT e.a FROM entries e JOIN entries e2 ON e.a=e2.a")).rowSource, undefined);
	assert.equal((await query("SELECT count(*) FROM entries")).rowSource, undefined);
	const active = await post(base, {session, database:"fixture", sql:"START TRANSACTION; " + select});
	assert.equal(active.pendingTransaction, true);
	const selected = active.results[1];
	assert.equal((await post(remove, {session, editId:selected.editIds[0]})).pendingTransaction, true);
	const inside = await post(base + "/results/" + active.batchId + "/refresh", {
		session, sql:select, index:1, page:1, replayToken:selected.replayToken
	});
	assert.equal(inside.pendingTransaction, true);
	assert.equal(inside.result.rows.length, 0);
	await post("/" + id + "/session", {session,action:"rollback"});
	assert.equal((await query(select)).rows.length, 1);
	const manualConn = await post("", {name:"Manual", host:"127.0.0.1", port:address.port, user:"root", password, settings:{transaction:"manual"}});
	const tx = "d".repeat(32);
	const txQuery = async () => (await post("/" + manualConn.id + "/query", {database:"fixture",session:tx, sql:select})).results[0];
	const txId = (await txQuery()).editIds[0];
	assert.equal((await post("/" + manualConn.id + "/query/delete-row", {session:tx,editId:txId})).pendingTransaction, true);
	assert.equal((await txQuery()).rows.length, 0);
	await post("/" + manualConn.id + "/session", {session:tx,action:"rollback"});
	assert.equal((await txQuery()).rows.length, 1);
});
