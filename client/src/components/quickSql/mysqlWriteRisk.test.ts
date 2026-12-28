import assert from "node:assert/strict";
import {test} from "node:test";
import {mysqlWriteRisks} from "./mysqlWriteRisk.ts";

test("warns before unbounded or constant-true MySQL deletes", async () => {
	for (const sql of [
		"delete from product_attr_print_config where 1=1",
		"DELETE FROM t WHERE (( 1 /* x */ = 1 )) ORDER BY id LIMIT 50",
		"DELETE FROM t WHERE id = 9 OR (TRUE AND 2 > 1)",
		"delete from t where not (1=0)", "delete from t where 'A'='A'",
		"delete from t where 1", "delete from t # where id=5",
		"delete from t limit 1", "DELETE t FROM t JOIN (SELECT * FROM x WHERE id=1) a ON a.id=t.id",
		"WITH x AS (SELECT * FROM t WHERE id=1) DELETE FROM t",
		"/*!50000 DELETE FROM t */", "truncate table t", "DROP TEMPORARY TABLE IF EXISTS t",
		"drop database demo", "drop schema demo"
	]) assert.equal((await mysqlWriteRisks(sql)).length, 1, sql);
});

test("ignores literals, ordinary comments, filters and nested predicates", async () => {
	for (const sql of [
		"DELETE FROM t WHERE id = 1", "delete from t where 1=1 AND id IN (SELECT id FROM a WHERE 1=1)",
		"DELETE FROM t WHERE id=3 OR (1=1 AND state='ok')", "DELETE FROM t WHERE 1=0",
		"delete from t WHERE name='a' and name='A'", "delete from t where id between 1 and 3",
		"SELECT 'delete from t; truncate table t; /*! delete from t */'", "/* DELETE FROM t */ SELECT 1",
		"EXPLAIN DELETE FROM t", "SELECT `delete` FROM t",
		"WITH t AS (SELECT 'delete') SELECT * FROM t"
	]) assert.deepEqual(await mysqlWriteRisks(sql), [], sql);
});

test("reports only dangerous statements in execution order, preserving source SQL", async () => {
	const risks = await mysqlWriteRisks("SELECT ';'; -- text\n DELETE FROM a WHERE id=3; DELETE FROM b WHERE 1=1; # ;\n TRUNCATE c;");
	assert.deepEqual(risks.map(r => [r.statement, r.sql]), [[3,"DELETE FROM b WHERE 1=1"], [4,"TRUNCATE c"]]);
});

const schema = {
	primaryKey: ["tenant", "order_no"],
	columns: [
		{name: "tenant", nullable: false}, {name: "order_no", nullable: false},
		{name: "created_at", nullable: false}, {name: "remark", nullable: true}
	]
};

test("recognizes primary keys, non-null columns, aliases, negations and broad ranges", async () => {
	for (const condition of [
		"order_no IS NOT NULL", "!(order_no IS NULL)", "NOT (o.tenant IS NULL)",
		"!ISNULL(o.order_no)", "NOT ISNULL(created_at)", "o.`order_no` = o.`order_no`",
		"remark IS NULL OR remark IS NOT NULL", "remark <=> remark", "order_no > 0", "0 < tenant",
		"created_at LIKE '%'", "remark='x' OR (o.tenant IS NOT NULL AND 2>1)"
	]) {
		for (const prefix of ["UPDATE orders AS o SET remark='x'", "DELETE o FROM orders o"]) {
			const sql = prefix + " WHERE " + condition;
			assert.equal((await mysqlWriteRisks(sql, "db", async () => schema)).length, 1, sql);
		}
	}
});

test("respects real filters, nullable fields and unrelated reads", async () => {
	for (const sql of [
		"UPDATE orders SET remark=NULL WHERE tenant IS NOT NULL AND order_no=123",
		"DELETE FROM orders WHERE remark IS NOT NULL", "UPDATE orders SET remark='x' WHERE !(remark IS NULL)",
		"UPDATE orders SET remark=1 WHERE tenant IS NULL", "DELETE FROM orders WHERE order_no BETWEEN 1 AND 2",
		"WITH x AS (SELECT 1) SELECT * FROM orders FOR UPDATE", "EXPLAIN UPDATE orders SET remark=NULL",
		"UPDATE orders SET remark='drop table a' WHERE 1=1 AND tenant=3", "DELETE FROM orders WHERE remark > 0"
	]) assert.deepEqual(await mysqlWriteRisks(sql, "db", async () => schema), [], sql);
});

test("resolves USE and explicit schemas once per batch, warns on unavailable metadata", async () => {
	const calls: string[] = [];
	const sql = "USE shop; UPDATE orders SET remark=1 WHERE order_no IS NOT NULL; DELETE FROM orders WHERE !ISNULL(tenant); DELETE FROM `other`.`orders` WHERE created_at IS NOT NULL";
	const risks = await mysqlWriteRisks(sql, "default", async (db, table) => {
		calls.push(db + "." + table);
		if (db === "other") throw Error("unavailable");
		return schema;
	});
	assert.deepEqual(calls, ["shop.orders","other.orders"]);
	assert.deepEqual(risks.map(r => r.statement), [2,3,4]);
	assert.match(risks[0].reason, /主键 order_no/);
	assert.match(risks[2].reason, /无法确认/);
});

test("covers UPDATE, CTE writes and destructive DDL without querying schema", async () => {
	let calls = 0;
	for (const sql of [
		"UPDATE orders SET flag=1", "UPDATE orders SET flag=1 WHERE 1=1 LIMIT 1",
		"WITH x AS (SELECT 1) UPDATE orders SET flag=1 WHERE true",
		"DROP INDEX idx ON t", "DROP VIEW v", "DROP PROCEDURE p", "DROP TRIGGER tr",
		"ALTER TABLE t DROP COLUMN c", "ALTER TABLE t DROP PARTITION p", "DROP USER u"
	]) assert.equal((await mysqlWriteRisks(sql, "db", async () => { calls++; return schema; })).length, 1, sql);
	assert.equal(calls, 0);
});
