import assert from "node:assert/strict";
import {test} from "node:test";
import {MysqlQueryBatch} from "../core/utils/mysqlQueryBatch.ts";
import {mysqlWritePlan} from "../core/utils/mysqlWritePlan.ts";

function plans(sql: string) {
	const batch = new MysqlQueryBatch(sql, {includeTokens: true});
	const result = [];
	for (let stmt; (stmt = batch.next());) {
		result.push(mysqlWritePlan(stmt.originalSql, stmt.command, stmt.tokens, stmt.start));
	}
	return result;
}

test("批量 SQL 仅分析真实写入，忽略字符串、标识符、普通注释、只读 CTE 和 EXPLAIN", () => {
	const result = plans([
		"SELECT 'delete; /*! UPDATE t */', `drop` FROM t FOR UPDATE",
		"/* DROP DATABASE d */ WITH x AS (SELECT 'delete') SELECT * FROM x FOR UPDATE",
		"EXPLAIN DELETE FROM t", "ALTER TABLE t ADD COLUMN `drop` INT",
		"INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a=1",
		"-- comment\nUPDATE t SET a='where' WHERE id=1",
		"DELETE FROM t # WHERE id=3\n"
	].join(";\n"));
	assert.deepEqual(result.map(p => p?.action), [undefined, undefined, undefined, undefined, undefined, "UPDATE", "DELETE"]);
	assert.equal(result[5]?.forceHigh, false);
	assert.equal(result[6]?.forceHigh, true);
	assert.deepEqual(plans("SELECT /*! SQL_NO_CACHE */ TRUNCATE(price, 1) FROM t FOR UPDATE; /*! SELECT 'delete' */"), [undefined, undefined]);
});

test("安全预查重建库、表、别名、条件与排序，不执行赋值表达式，LIMIT 限制计数和样本", () => {
	const [plan] = plans("UPDATE IGNORE `sales`.`or``ders` AS o SET a=expensive() WHERE (o.id BETWEEN 1 AND 30 AND o.state IN ('it''s','a;#')) AND value >= -1.5 ORDER BY o.id DESC LIMIT 2");
	assert.equal(plan?.database, "sales");
	assert.equal(plan?.table, "or`ders");
	assert.equal(plan?.confirmation, "UPDATE");
	assert.equal(plan?.forceHigh, false);
	const source = " FROM `sales`.`or``ders` AS `o` WHERE (`o`.`id` BETWEEN 1 AND 30 AND `o`.`state` IN ('it''s', 'a;#')) AND `value` >= -1.5";
	assert.equal(plan?.countSql, "SELECT LEAST(COUNT(*), 2) AS affectedRows" + source);
	assert.equal(plan?.previewSql, "SELECT *" + source + " ORDER BY `o`.`id` DESC LIMIT 2");
	const [del] = plans("DELETE FROM orders WHERE id=7 /* ignored */ AND done IS NULL LIMIT 80");
	assert.equal(del?.previewSql, "SELECT * FROM `orders` WHERE `id` = 7 AND `done` IS NULL LIMIT 5");
	assert.equal(del?.forceHigh, false);
});

test("无条件、恒真或可能覆盖整表的条件强制高风险", () => {
	for (const tail of ["", "LIMIT 1", "WHERE TRUE", "WHERE (1=1)", "WHERE 2>1", "WHERE id=7 OR 1=1",
		"WHERE 'x'='x'", "WHERE id=id", "WHERE NOT (1=0)", "WHERE id IS NOT NULL", "WHERE name LIKE '%'"]) {
		for (const prefix of ["DELETE FROM t", "UPDATE t SET x=(SELECT x FROM s WHERE id=1)"]) {
			const sql = prefix + " " + tail;
			assert.equal(plans(sql)[0]?.forceHigh, true, sql);
		}
	}
	assert.equal(plans("DELETE FROM t WHERE 1=1 AND id=1")[0]?.forceHigh, false);
});

test("复杂及含副作用的表达式、可执行注释和复合语句只警告，不拼接预查 SQL", () => {
	for (const sql of [
		"DELETE FROM orders WHERE id IN (SELECT id FROM t)", "UPDATE t SET a=1 WHERE id=sleep(2)",
		"DELETE FROM t WHERE CURRENT_DATE > 0", "DELETE FROM t WHERE 1e1 > 2", "DELETE FROM t WHERE 0x1 = 1",
		"/*!99999 SELECT 1 */ /*!50000 ALTER TABLE t DROP COLUMN a */",
		"/*!99999 SELECT 1 */ /*!50000 WITH x AS (SELECT 1) DELETE FROM t */",
		"DELETE FROM t WHERE test(id)", "DELETE FROM t WHERE id=1 ORDER BY risky()",
		"DELETE FROM t WHERE id=1 INTO OUTFILE 'x'", "DELETE FROM t WHERE @x:=id",
		"DELETE FROM t WHERE name='a\\b'", "DELETE FROM t WHERE id=1 /*! OR 1=1 */",
		"WITH x AS (SELECT 1) UPDATE t SET x=1", "WITH x AS (SELECT 1) DELETE FROM t WHERE id=1",
		"DELETE t FROM t JOIN a ON t.id=a.id", "UPDATE t,t2 SET t.a=1 WHERE id=1",
		"EXPLAIN ANALYZE DELETE t FROM t JOIN x ON x.id=t.id", "/*!99999 SELECT 1 */ /*!50000 DELETE FROM t */", "/*!50000 DELETE FROM t */", "/*M! UPDATE t SET v=1 */", "DELIMITER //\nSELECT 1; DELETE FROM t//"
	]) {
		const [plan] = plans(sql);
		assert.equal(plan?.forceHigh, true, sql);
		assert.equal(plan?.countSql, undefined, sql);
		assert.equal(plan?.previewSql, undefined, sql);
	}
});

test("破坏性 DDL 强确认使用单个表名或操作关键字", () => {
	for (const [sql, confirmation] of [
		["TRUNCATE TABLE db.orders", "orders"], ["TRUNCATE orders", "orders"],
		["DROP TEMPORARY TABLE IF EXISTS `one`.`Orders`", "Orders"], ["DROP TABLE a,b", "DROP"],
		["DROP DATABASE demo", "DROP"], ["DROP SCHEMA demo", "DROP"], ["DROP INDEX i ON t", "DROP"],
		["ALTER TABLE orders DROP COLUMN test", "ALTER"], ["ALTER TABLE t DROP PARTITION p", "ALTER"],
		["ALTER TABLE t TRUNCATE PARTITION ALL", "ALTER"]
	] as const) {
		const plan = mysqlWritePlan(sql, sql.split(" ")[0]!);
		assert.equal(plan?.forceHigh, true, sql);
		assert.equal(plan?.confirmation, confirmation, sql);
		assert.equal(plan?.countSql, undefined);
	}
});
