import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import Fastify from "fastify";
import {databaseQueryPageSize, type DatabaseColumn, type DatabaseTableSchema} from "../../shared/databaseManager.js";
import {databaseManagerRoutes} from "../src/routes/databaseManager.js";
import {buildRowMutation, buildRowsQuery} from "../src/utils/databaseManager.js";
import {assertReadOnlySql, mcpMysqlErrorMessage} from "../src/utils/mysqlWorkbench.js";
import {MysqlQueryBatch} from "../src/utils/mysqlQueryBatch.js";
import {MysqlQueryResults} from "../src/utils/mysqlQueryResults.js";
import {editStrategy, MysqlRowEdits, planCellEdit, previewCellEdit, type MysqlRowSource} from "../src/utils/mysqlRowEdits.js";
import {MysqlCellTexts} from "../src/utils/mysqlCellTexts.js";
import {rejectMcpDatabaseHttp} from "../src/utils/mcpDatabaseHttp.js";
import {closeVaultDb} from "../src/utils/vaultDb.js";

const baseCol: DatabaseColumn = {
	name: "id", type: "bigint unsigned", dataType: "bigint", nullable: false, defaultValue: null,
	extra: "", comment: "", writable: true
};
const schema: DatabaseTableSchema = {
	type: "table", primaryKey: ["id", "tenant"],
	columns: [
		baseCol,
		{...baseCol, name: "tenant", dataType: "varchar", type: "varchar(20)"},
		{...baseCol, name: "remark", dataType: "text", type: "text", nullable: true},
		{...baseCol, name: "payload", dataType: "blob", type: "blob", writable: false}
	]
};
const target = {connectionId: "fixture", database: "sample-db", table: "odd`table"};

test("inline edits prioritize complete keys and compare nullable original values when no key is usable", () => {
	const columns = schema.columns.map(({name}) => name);
	const original = ["18446744073709551615", "east", null, Buffer.from([0, 255])];
	const source: MysqlRowSource = {
		target, columns, session: "pool", allowAll: true,
		schema: {...schema, uniqueKeys: [["id", "tenant"]], engine: "InnoDB"},
	};
	const primary = planCellEdit(source, original, 2, "line one\nline two", source.schema);
	assert.equal(editStrategy(source, original)?.kind, "primary");
	assert.match(primary.sql, /`id` = CAST\(\? AS DECIMAL\(20,0\)\).*`tenant` = \?.*`remark` IS NULL LIMIT 1/);
	assert.match(previewCellEdit(primary), /line one\\nline two/);
	assert.equal(primary.lockSql, undefined);
	assert.equal(editStrategy({...source, columns: ["tenant", "remark"]}, ["east", null]), undefined);

	const noPrimary = {...source, schema: {...source.schema, primaryKey: []}};
	assert.equal(editStrategy(noPrimary, original)?.kind, "unique");
	const unkeyed = [original[0]!, null, "", original[3]!];
	const fallback = planCellEdit(noPrimary, unkeyed, 2, "new", noPrimary.schema);
	assert.match(fallback.lockSql!, /`tenant` IS NULL.*`remark`.*`payload`.*LIMIT 2 FOR UPDATE/);
	assert.deepEqual(fallback.params, ["new", unkeyed[0], "", unkeyed[3]]);
	assert.match(previewCellEdit(fallback), /X'00ff'/i);
	assert.equal(editStrategy({...noPrimary, schema: {...noPrimary.schema, engine: "MyISAM"}}, unkeyed), undefined);
	assert.throws(() => planCellEdit(noPrimary, unkeyed, 2, "new", {...noPrimary.schema, uniqueKeys: [["id"]]}), /无法可靠定位/);
});

test("inline edit references are scoped to one connection and session and can be consumed once", () => {
	const source: MysqlRowSource = {target, columns: ["id", "tenant", "remark"], session: "query", allowAll: true,
		schema: {...schema, uniqueKeys: [], engine: "InnoDB"}};
	const snapshots = new MysqlRowEdits();
	const id = snapshots.save(source, "console", ["9007199254740993", "east", "old"]);
	assert.ok(id);
	assert.deepEqual(snapshots.read(target.connectionId, "console", id).values, ["9007199254740993", "east", "old"]);
	assert.throws(() => snapshots.read(target.connectionId, "different", id), /已过期/);
	assert.throws(() => snapshots.read("different", "console", id), /已过期/);
	snapshots.consume(id);
	assert.throws(() => snapshots.read(target.connectionId, "console", id), /已过期/);
});

test("keeps long cell text apart from its preview and scopes it to the connection and session", () => {
	const texts = new MysqlCellTexts();
	const full = "第一行\n" + "数据".repeat(2600) + "\n完整结尾";
	const cell = texts.preview(full, "fixture", "session");
	assert.ok(typeof cell === "object" && cell?.kind === "truncated" && cell.textId);
	assert.equal(cell.text, full.slice(0, 4096));
	assert.equal(texts.read("fixture", cell.textId, "other"), undefined);
	assert.equal(texts.read("other", cell.textId, "session"), undefined);
	assert.equal(texts.read("fixture", cell.textId, "session"), full);
	assert.deepEqual(texts.preview(full), {kind: "truncated", text: cell.text});
	assert.equal(texts.preview("短文本"), "短文本");
	texts.forget("fixture", "session");
	assert.equal(texts.read("fixture", cell.textId, "session"), undefined);
});

test("builds bounded MySQL pages with a literal filter and a composite-key sort", () => {
	const plan = buildRowsQuery(target, schema, {page: 3, size: 25, filterColumn: "remark", filter: "%_='"});
	assert.match(plan.sql, /FROM `sample-db`\.`odd``table` WHERE CAST\(`remark` AS CHAR\) LIKE \? ESCAPE '='/);
	assert.match(plan.sql, /ORDER BY `id`, `tenant` LIMIT 26 OFFSET 50$/);
	assert.match(plan.sql, /OCTET_LENGTH\(`payload`\)/);
	assert.deepEqual(plan.params, ["%=%=_=='%"]);
	assert.throws(() => buildRowsQuery(target, schema, {page: 1, size: 25, filterColumn: "missing", filter: "x"}), /筛选字段/);
});

test("keeps values separate from identifiers and requires the complete primary key for mutation", () => {
	const key = ["18446744073709551614", "literal'"];
	const plan = buildRowMutation(target, schema, "update", [{column: "remark", value: "O'Brien"}], key);
	assert.match(plan.sql, /UPDATE `sample-db`\.`odd``table` SET `remark` = \? WHERE .+ AND `tenant` = \? LIMIT 1$/);
	assert.match(plan.sql, /`id` = CAST\(\? AS DECIMAL\(20,0\)\)/);
	assert.match(buildRowMutation(target, schema, "delete", [], key, true).sql, /`id` = CAST\(\? AS UNSIGNED\)/);
	assert.deepEqual(plan.params, ["O'Brien", ...key]);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], [key[0]!]), /完整的主键/);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], ["abc", key[1]!]), /主键值无效/);
	assert.throws(() => buildRowMutation(target, schema, "delete", [], ["18446744073709551616", key[1]!]), /超出类型范围/);
	assert.throws(() => buildRowMutation(target, schema, "update", [{column: "id", value: "1"}], key), /不可写字段/);
	assert.throws(() => buildRowMutation(target, schema, "insert", [{column: "payload", value: "bad"}]), /不可写字段/);
	assert.throws(() => buildRowMutation(target, {...schema, type: "view"}, "insert", []), /视图仅支持查看/);
});

test("read-only SQL supports cross-schema joins, CTEs and subqueries", () => {
	assert.doesNotThrow(() => assertReadOnlySql(`WITH paid AS (SELECT id FROM billing.payments)
		SELECT a.id FROM orders AS a JOIN crm.customers AS c ON c.id = a.id
		WHERE EXISTS(SELECT 1 FROM paid WHERE paid.id = a.id);`));
	assert.doesNotThrow(() => assertReadOnlySql("SHOW TABLES"));
	assert.doesNotThrow(() => assertReadOnlySql("EXPLAIN SELECT COUNT(*) FROM orders"));
});

test("read-only SQL rejects direct writes, side effects and executable comments", () => {
	for (const sql of [
		"UPDATE orders SET id = 2", "WITH ids AS (SELECT 1) DELETE FROM orders", "SELECT 1; SELECT 2;",
		"SELECT 1 /*! INTO OUTFILE 'x' */", "SELECT 1 INTO DUMPFILE 'x'", "SELECT @id := 1",
		"SELECT * FROM orders FOR UPDATE", "SELECT * FROM orders LOCK IN SHARE MODE",
		"SELECT reporting.write_data()", "SELECT GET_LOCK('test', 1)", "SELECT LOAD_FILE('x')",
		"CALL mutate()", "SET SESSION TRANSACTION READ WRITE", "EXPLAIN ANALYZE DELETE FROM orders"
	]) assert.throws(() => assertReadOnlySql(sql), {statusCode: 403}, sql);
});

test("keeps diagnostics while redacting saved MySQL and SSH credentials", () => {
	const credentials = {
		host: "mysql.example.test", port: 3306, user: "report+reader", password: "fixture-db'password",
		sshSecret: "fixture-private-key\nsecond-line",
		transport: {ca: "fixture-cert", ssh: {
			host: "ssh.example.test", port: 22, user: "fixture-ssh-user", fingerprint: "fixture-key-pin", auth: "key" as const
		}}
	};
	const login = Object.assign(new Error("Access denied for user 'report+reader'@'127.0.0.1' (using password: YES)"),
		{code: "ER_ACCESS_DENIED_ERROR", sql: "internal request details"});
	assert.equal(mcpMysqlErrorMessage(login, credentials),
		"ER_ACCESS_DENIED_ERROR: Access denied for user '[REDACTED]'@'127.0.0.1' (using password: YES)");

	const query = Object.assign(new Error("unused diagnostic"), {code: "ER_DUP_ENTRY",
		sqlMessage: String.raw`Duplicate entry 'fixture-db\'password' for key 'report+reader_stats.PRIMARY'`});
	assert.equal(mcpMysqlErrorMessage(query, credentials),
		"ER_DUP_ENTRY: Duplicate entry '[REDACTED]' for key 'report+reader_stats.PRIMARY'");
	const ssh = new Error(String.raw`SSH handshake failed for fixture-ssh-user: fixture-private-key\nsecond-line (fixture-cert, fixture-key-pin)`);
	assert.equal(mcpMysqlErrorMessage(ssh, credentials),
		"SSH handshake failed for [REDACTED]: [REDACTED] ([REDACTED], [REDACTED])");
	const network = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3306"), {code: "ECONNREFUSED"});
	assert.match(mcpMysqlErrorMessage(network, credentials), /ECONNREFUSED 127\.0\.0\.1:3306/);
});

test("splits MySQL statements around quoted delimiters, comments and DELIMITER directives", () => {
	const reader = new MysqlQueryBatch(`-- a comment ; alone
		SELECT ';' AS \`value;\`, 'it''s fine'; SELECT 2--1;
		DELIMITER $$
		CREATE PROCEDURE my_proc() BEGIN SELECT ';'; SELECT 2; END$$
		DELIMITER ;
		# trailing comment ;`);
	assert.match(reader.next()!.sql, /SELECT ';' AS `value;`, 'it''s fine' LIMIT 500$/);
	assert.equal(reader.next()!.sql, "SELECT 2--1 LIMIT 500");
	assert.equal(reader.next()!.sql, "CREATE PROCEDURE my_proc() BEGIN SELECT ';'; SELECT 2; END");
	assert.equal(reader.next(), undefined);
	const mode = new MysqlQueryBatch("SET sql_mode='NO_BACKSLASH_ESCAPES'; SELECT 'a\\'; SELECT 3;");
	assert.match(mode.next()!.sql, /^SET /);
	assert.equal(mode.next(true)!.sql, "SELECT 'a\\' LIMIT 500");
	assert.equal(mode.next(true)!.sql, "SELECT 3 LIMIT 500");
	const doubleQuoted = new MysqlQueryBatch(String.raw`SELECT "a\";b"; SELECT 4;`);
	assert.match(doubleQuoted.next()!.sql, /;b" LIMIT 500$/);
	assert.equal(doubleQuoted.next()!.sql, "SELECT 4 LIMIT 500");
});

test("inserts an outer LIMIT without changing nested limits, user offsets, writes or locking clauses", () => {
	const reader = new MysqlQueryBatch([
		"SELECT * FROM (SELECT * FROM orders LIMIT 3) t",
		"SELECT * FROM orders LIMIT 8 OFFSET 6",
		"SELECT * FROM orders LIMIT 8,6",
		"WITH c AS (SELECT 1 LIMIT 1) SELECT * FROM c",
		"WITH c AS (SELECT 1) UPDATE orders SET id=4",
		"INSERT INTO archive SELECT * FROM orders",
		"(SELECT id FROM old_orders LIMIT 1) UNION (SELECT id FROM new_orders) ORDER BY id",
		"SELECT * FROM orders FOR UPDATE",
		"SELECT * FROM orders INTO OUTFILE '/tmp/fixture'",
		"SELECT * FROM orders # trailing comment LIMIT 16"
	].join(";\n"));
	const nested = reader.next()!;
	assert.match(nested.sql, /LIMIT 3\) t LIMIT 500$/);
	assert.match(nested.sqlAtOffset!(1000), /LIMIT 3\) t LIMIT 500 OFFSET 1000$/);
	const manual = reader.next()!;
	assert.equal(manual.sql, "SELECT * FROM orders LIMIT 8 OFFSET 6");
	assert.equal(manual.sqlAtOffset, undefined);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders LIMIT 8,6");
	assert.match(reader.next()!.sql, /SELECT \* FROM c LIMIT 500$/);
	assert.equal(reader.next()!.sql, "WITH c AS (SELECT 1) UPDATE orders SET id=4");
	assert.equal(reader.next()!.sql, "INSERT INTO archive SELECT * FROM orders");
	assert.match(reader.next()!.sql, /ORDER BY id LIMIT 500$/);
	const locking = reader.next()!;
	assert.match(locking.sql, /LIMIT 500 FOR UPDATE$/);
	assert.equal(locking.sqlAtOffset, undefined);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders INTO OUTFILE '/tmp/fixture'");
	assert.match(reader.next()!.sqlAtOffset!(500), /LIMIT 500 OFFSET 500\s+# trailing comment LIMIT 16$/);
});

test("caches and pages the results separately, and rejects stale or foreign batch lookups", () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const first = store.addResult(batch, {statement: 1, part: 1, columns: ["id"], summary: "orders"});
	const second = store.addResult(batch, {statement: 2, part: 1, columns: ["id"], summary: "payments"});
	for (let index = 0; index < 1060; index++) store.addRow(batch, first, [String(index)]);
	store.addRow(batch, second, ["different result"]);
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
	const metadata = store.complete(batch);
	assert.equal(metadata[0]?.rows?.length, 500);
	assert.equal(metadata[0]?.rowCount, 1060);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 2, databaseQueryPageSize)?.rows.at(-1), ["999"]);
	assert.equal(store.page("connection", "console", batch.id, 0, 3, databaseQueryPageSize)?.rows.length, 60);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 3, 25)?.rows[0], ["50"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 25)?.rows, [["different result"]]);
	assert.equal(store.page("another", "console", batch.id, 0, 1, 25), undefined);
	store.start("connection", "console");
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
});

test("fetches a full automatic next page and stops on a short or empty page without replacing cached results", async () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const info = {statement: 1, part: 1, columns: ["id"], summary: "orders", autoLimit: 500};
	const initial = store.addResult(batch, info);
	for (let index = 0; index < 500; index++) store.addRow(batch, initial, [String(index)]);
	store.setAutomaticQuery(batch, 0, (offset) => `SELECT id FROM orders ORDER BY id LIMIT 500 OFFSET ${offset}`);
	const other = store.addResult(batch, {...info, statement: 2});
	store.addRow(batch, other, ["other"]);
	assert.equal(store.complete(batch)[0]?.hasNext, true);
	for (const [page, count] of [[2, 500], [3, 21], [4, 0]] as const) {
		const offset = (page - 1) * 500;
		const result = await store.automaticPage("connection", "console", batch.id, 0, page, async (current, sql) => {
			assert.equal(sql, `SELECT id FROM orders ORDER BY id LIMIT 500 OFFSET ${offset}`);
			const fetched = store.addResult(current, info);
			for (let index = 0; index < count; index++) store.addRow(current, fetched, [String(offset + index)]);
		});
		assert.equal(result?.rows.length, count);
		assert.equal(result?.hasNext, count === 500);
		assert.deepEqual(result?.rows[0], count ? [String(offset)] : undefined);
	}
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 1, 500)?.rows[0], ["0"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 500)?.rows, [["other"]]);
	store.clearAutomaticQueries(batch);
	assert.equal(await store.automaticPage("connection", "console", batch.id, 0, 2, async () => assert.fail("Query must not run")), undefined);
});

test("persists workspace tabs and keeps query console history when closing mixed tabs", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-database-consoles-"));
	const previousDir = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = directory;
	const app = Fastify();
	t.after(async () => {
		await app.close();
		closeVaultDb();
		if (previousDir === undefined) delete process.env.SQLITE_DIR;
		else process.env.SQLITE_DIR = previousDir;
		await rm(directory, {recursive: true, force: true});
	});
	app.addHook("onRequest", rejectMcpDatabaseHttp);
	await app.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object) =>
		(await app.inject({method, url: `/databaseManager${path}`, headers: {"x-node-tools-database": "1"}, payload})).json();
	const base = "/query-consoles";
	const workspace = "/workspace-tabs";
	const connection = await call("POST", "/connections", {name: "Fixture", host: "127.0.0.1", port: 3306, user: "fixture"});
	assert.equal(connection.code, 200);
	const connectionId = connection.result.id;
	const created = await call("POST", base, {connectionId, sql: "", database: null});
	const second = await call("POST", base, {connectionId, sql: "SELECT 2", database: null});
	assert.equal(created.code, 200);
	assert.equal(second.code, 200);
	const tableTarget = {connectionId, database: "fixture_db", table: "orders"};
	const openedTable = await call("POST", `${workspace}/tables`, tableTarget);
	assert.equal(openedTable.code, 200);
	assert.deepEqual(openedTable.result, {id: openedTable.result.id, ...tableTarget});
	assert.deepEqual((await call("POST", `${workspace}/tables`, tableTarget)).result, openedTable.result);
	const {id, generation} = created.result;
	const name = "订单核对";
	assert.equal(created.result.name, `查询 ${id}`);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: " "})).code, 400);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: ` ${name} `})).code, 200);
	const script = "  SELECT 1;\n  SELECT 2;\n";
	assert.equal((await call("PATCH", `${base}/${id}`, {generation, sql: script, database: "fixture_db"})).code, 200);
	closeVaultDb();
	const reopenedDb = (await call("GET", base)).result;
	assert.deepEqual(reopenedDb.map((item: {sql: string}) => item.sql), [script, "SELECT 2"]);
	assert.equal(reopenedDb[0].name, name);
	const reopenedWorkspace = (await call("GET", workspace)).result;
	assert.equal(reopenedWorkspace.length, 3);
	assert.deepEqual(reopenedWorkspace.find(({kind}: {kind: string}) => kind === "table"), {kind: "table", tab: openedTable.result});
	assert.equal((await call("DELETE", `${base}/${id}`)).code, 409);
	assert.equal((await call("POST", `${workspace}/close`, {
		consoles: [{id, generation}, second.result], tableTabs: [openedTable.result.id],
	})).code, 200);
	assert.deepEqual((await call("GET", base)).result, []);
	assert.deepEqual((await call("GET", workspace)).result, []);
	const history = (await call("GET", `${base}/history`)).result;
	assert.deepEqual(history.map((item: {id: number}) => item.id), [second.result.id, id]);
	assert.equal(history[1].preview, script);
	assert.equal(history[1].database, "fixture_db");
	assert.equal(history[1].name, name);
	assert.equal((await call("PATCH", `${base}/${id}/name`, {generation, name: "已关闭"})).code, 409);
	const restored = (await call("POST", `${base}/${id}/reopen`)).result;
	assert.deepEqual(restored, {id, generation: generation + 1, connectionId, sql: script, database: "fixture_db", name});
	assert.equal((await call("PATCH", `${base}/${id}`, {generation, sql: "stale", database: null})).code, 409);
	await call("POST", `${base}/close`, {consoles: [{id, generation}]});
	assert.deepEqual((await call("GET", base)).result, [restored]);
	assert.equal((await call("DELETE", `${base}/${second.result.id}`)).code, 200);
	assert.equal((await call("POST", `${base}/${second.result.id}/reopen`)).code, 404);
	const denied = await app.inject({url: `/databaseManager${base}`, headers: {authorization: "Bearer ntmcp_fixture"}});
	assert.equal(denied.statusCode, 403);
	assert.doesNotMatch(denied.body, /SELECT 1/);
	assert.equal((await app.inject({url: `/databaseManager${workspace}`, headers: {authorization: "Bearer ntmcp_fixture"}})).statusCode, 403);
	const newTable = await call("POST", `${workspace}/tables`, tableTarget);
	assert.equal(newTable.code, 200);
	assert.notEqual(newTable.result.id, openedTable.result.id);
	assert.equal((await call("DELETE", `/connections/${connectionId}`)).code, 200);
	assert.deepEqual((await call("GET", base)).result, []);
	assert.deepEqual((await call("GET", workspace)).result, []);
	assert.equal((await call("POST", `${workspace}/tables`, tableTarget)).code, 404);
	const orphan = (await call("GET", `${base}/history`)).result[0];
	assert.equal(orphan.id, id);
	assert.equal(orphan.connectionName, "Fixture");
	assert.equal(orphan.connectionAvailable, false);
	assert.equal((await call("POST", `${base}/${id}/reopen`)).code, 404);
	assert.equal((await call("DELETE", `${base}/${id}`)).code, 200);
	assert.deepEqual((await call("GET", `${base}/history`)).result, []);
});
