import assert from "node:assert/strict";
import {test} from "node:test";
import type {Connection} from "../storage/databases.js";
import {analyzeMcpMysql, editMysqlSql} from "../core/utils/mysqlMcpSql.js";
import {authorizeMcpMysqlBatch, parseMcpMysqlBatch} from "../core/utils/mysqlMcpPolicy.js";

test("classifies MySQL compound statements through their sources, JOINs and conflict actions", () => {
	const joined = analyzeMcpMysql("UPDATE sample t JOIN rates r ON t.id = r.id SET t.amount = r.amount");
	assert.deepEqual([...joined.permissions], ["database.update"]);
	assert.deepEqual(joined.reads.map(({name}) => name), ["sample", "rates"]);
	const cte = analyzeMcpMysql("WITH ids AS (SELECT id FROM rates) DELETE FROM sample WHERE id IN (SELECT id FROM ids)");
	assert.deepEqual([...cte.permissions], ["database.delete"]);
	assert.ok(cte.reads.some(({name}) => name === "rates"));
	assert.deepEqual(analyzeMcpMysql("INSERT INTO sample TABLE rates").reads, [{name: "rates"}]);
	assert.deepEqual(analyzeMcpMysql("SELECT 1 UNION TABLE rates").reads, [{name: "rates"}]);
	assert.deepEqual([...analyzeMcpMysql("INSERT INTO sample VALUES (1) ON DUPLICATE KEY UPDATE id = 2").permissions],
		["database.insert", "database.update"]);
	assert.deepEqual([...analyzeMcpMysql("REPLACE INTO sample VALUES (1)").permissions], ["database.insert", "database.delete"]);
});

test("recognizes temporary cleanup and uses INVOKER for definitions without an explicit SQL security characteristic", () => {
	assert.deepEqual([...analyzeMcpMysql("DROP TEMPORARY TABLE IF EXISTS work").permissions], []);
	assert.deepEqual([...analyzeMcpMysql("DROP TABLE IF EXISTS work").permissions], ["database.drop"]);
	const sql = "CREATE PROCEDURE summarize() BEGIN DECLARE n INT DEFAULT 0; SET n = 2; SELECT n; END";
	const analysis = analyzeMcpMysql(sql);
	assert.equal(analysis.change?.kind, "createRoutine");
	if (analysis.change?.kind !== "createRoutine") assert.fail("routine analysis missing");
	assert.ok(analysis.change.securityEdit);
	assert.match(editMysqlSql(sql, [analysis.change.securityEdit]), /\(\) SQL SECURITY INVOKER BEGIN/);
	assert.deepEqual([...analysis.permissions], []);
});

test("rejects unauditable effects and checks every statement in a batch before any SQL is sent", () => {
	assert.throws(() => parseMcpMysqlBatch("SELECT 1; DELETE FROM sample", new Set(["database.read"])), /第 2 条 SQL.*database\.delete/);
	assert.throws(() => analyzeMcpMysql("SELECT 1 INTO OUTFILE 'fixture.txt'"), /服务器文件输出/);
	assert.throws(() => analyzeMcpMysql("CREATE PROCEDURE p() BEGIN PREPARE q FROM @text; EXECUTE q; END"), /不支持此语句/);
	assert.throws(() => analyzeMcpMysql("CREATE PROCEDURE p() SQL SECURITY DEFINER SELECT 1"), /SQL SECURITY INVOKER/);
	assert.throws(() => analyzeMcpMysql("SET SESSION sql_mode = ''"), /SET 仅支持/);
	assert.doesNotThrow(() => analyzeMcpMysql("SELECT '/*! literal text */'"));
});

test("resolves CTE references using their query scope", () => {
	const analyze = (sql: string) => analyzeMcpMysql(sql).reads;
	assert.deepEqual(analyze("WITH demo AS (SELECT 1 AS n) SELECT n FROM demo"), []);
	assert.deepEqual(analyze("WITH demo AS (SELECT 1 AS n), report AS " +
		"(WITH detail AS (SELECT n FROM demo) SELECT n FROM detail) SELECT n FROM report"), []);
	assert.deepEqual(analyze("WITH RECURSIVE nums(n) AS " +
		"(SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 3) SELECT n FROM nums"), []);
	assert.deepEqual(analyze("WITH report AS (SELECT * FROM archive.report) SELECT * FROM report"),
		[{schema: "archive", name: "report"}]);
	assert.deepEqual(analyze("WITH report AS (SELECT * FROM report) SELECT * FROM report"), [{name: "report"}]);
	assert.deepEqual(analyze("WITH first_rows AS (SELECT * FROM later_rows), later_rows AS (SELECT 1) " +
		"SELECT * FROM first_rows"), [{name: "later_rows"}]);
	assert.deepEqual(analyze("WITH report AS (SELECT 1) SELECT * FROM archive.report"), [{schema: "archive", name: "report"}]);
	assert.deepEqual(analyze("WITH ids AS (SELECT id FROM archive.rates) " +
		"DELETE FROM archive.sample WHERE id IN (SELECT id FROM ids)"), [{schema: "archive", name: "rates"}]);

	const mixedCase = "WITH Report AS (SELECT 1) SELECT * FROM report";
	assert.deepEqual(analyze(mixedCase), [{name: "report"}]);
	assert.deepEqual(analyzeMcpMysql(mixedCase, false, true).reads, []);
});

test("uses the connected instance's name comparison for view metadata and rechecks", async () => {
	for (const lowerCase of [0, 1, 2]) {
		const statements = parseMcpMysqlBatch("SELECT * FROM SalesDb.MonthlyReport", new Set(["database.read"]));
		const queries: string[] = [];
		const conn = {
			query: async () => [[{name: null, lowerCase}]],
			execute: async ({sql}: {sql: string}, parameters: string[]) => {
				queries.push(sql);
				assert.deepEqual(parameters, ["SalesDb", "MonthlyReport"]);
				return [sql.includes("INFORMATION_SCHEMA.TABLES") ? [{type: "VIEW"}] : [{definition: "SELECT 1"}]];
			}
		} as unknown as Connection;
		const [plan] = await authorizeMcpMysqlBatch(conn, "connection", "key", new Set(["database.read"]), statements, () => {});
		await plan?.check?.();
		const expected = lowerCase === 0 ? "BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ?" :
			"BINARY LOWER(TABLE_SCHEMA) = BINARY LOWER(?) AND BINARY LOWER(TABLE_NAME) = BINARY LOWER(?)";
		assert.equal(queries.length, 4);
		assert.ok(queries.every((query) => query.endsWith(expected)));
		assert.ok(queries.some((query) => query.includes("INFORMATION_SCHEMA.VIEWS")));
	}
});
