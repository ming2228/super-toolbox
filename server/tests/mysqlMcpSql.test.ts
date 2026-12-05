import assert from "node:assert/strict";
import {test} from "node:test";
import {analyzeMcpMysql, editMysqlSql} from "../src/utils/mysqlMcpSql.js";
import {parseMcpMysqlBatch} from "../src/utils/mysqlMcpPolicy.js";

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
