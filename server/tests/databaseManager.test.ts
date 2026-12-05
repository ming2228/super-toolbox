import {test} from "node:test";
import assert from "node:assert/strict";
import type {DatabaseColumn, DatabaseTableSchema} from "../../shared/databaseManager.js";
import {buildRowMutation, buildRowsQuery} from "../src/utils/databaseManager.js";
import {assertReadOnlySql, mcpMysqlErrorMessage} from "../src/utils/mysqlWorkbench.js";
import {MysqlQueryBatch} from "../src/utils/mysqlQueryBatch.js";
import {MysqlQueryResults} from "../src/utils/mysqlQueryResults.js";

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
	assert.match(reader.next()!.sql, /SELECT ';' AS `value;`, 'it''s fine' LIMIT 1000$/);
	assert.equal(reader.next()!.sql, "SELECT 2--1 LIMIT 1000");
	assert.equal(reader.next()!.sql, "CREATE PROCEDURE my_proc() BEGIN SELECT ';'; SELECT 2; END");
	assert.equal(reader.next(), undefined);
	const mode = new MysqlQueryBatch("SET sql_mode='NO_BACKSLASH_ESCAPES'; SELECT 'a\\'; SELECT 3;");
	assert.match(mode.next()!.sql, /^SET /);
	assert.equal(mode.next(true)!.sql, "SELECT 'a\\' LIMIT 1000");
	assert.equal(mode.next(true)!.sql, "SELECT 3 LIMIT 1000");
	const doubleQuoted = new MysqlQueryBatch(String.raw`SELECT "a\";b"; SELECT 4;`);
	assert.match(doubleQuoted.next()!.sql, /;b" LIMIT 1000$/);
	assert.equal(doubleQuoted.next()!.sql, "SELECT 4 LIMIT 1000");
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
	assert.match(reader.next()!.sql, /LIMIT 3\) t LIMIT 1000$/);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders LIMIT 8 OFFSET 6");
	assert.equal(reader.next()!.sql, "SELECT * FROM orders LIMIT 8,6");
	assert.match(reader.next()!.sql, /SELECT \* FROM c LIMIT 1000$/);
	assert.equal(reader.next()!.sql, "WITH c AS (SELECT 1) UPDATE orders SET id=4");
	assert.equal(reader.next()!.sql, "INSERT INTO archive SELECT * FROM orders");
	assert.match(reader.next()!.sql, /ORDER BY id LIMIT 1000$/);
	assert.match(reader.next()!.sql, /LIMIT 1000 FOR UPDATE$/);
	assert.equal(reader.next()!.sql, "SELECT * FROM orders INTO OUTFILE '/tmp/fixture'");
	assert.match(reader.next()!.sql, /LIMIT 1000\s+# trailing comment LIMIT 16$/);
});

test("caches and pages the results separately, and rejects stale or foreign batch lookups", () => {
	const store = new MysqlQueryResults();
	const batch = store.start("connection", "console");
	const first = store.addResult(batch, {statement: 1, part: 1, columns: ["id"], summary: "orders"});
	const second = store.addResult(batch, {statement: 2, part: 1, columns: ["id"], summary: "payments"});
	for (let index = 0; index < 60; index++) store.addRow(batch, first, [String(index)]);
	store.addRow(batch, second, ["different result"]);
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
	const metadata = store.complete(batch);
	assert.equal(metadata[0]?.rows?.length, 25);
	assert.equal(metadata[0]?.rowCount, 60);
	assert.deepEqual(store.page("connection", "console", batch.id, 0, 3, 25)?.rows[0], ["50"]);
	assert.deepEqual(store.page("connection", "console", batch.id, 1, 1, 25)?.rows, [["different result"]]);
	assert.equal(store.page("another", "console", batch.id, 0, 1, 25), undefined);
	store.start("connection", "console");
	assert.equal(store.page("connection", "console", batch.id, 0, 1, 25), undefined);
});
