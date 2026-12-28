import assert from "node:assert/strict";
import {test} from "node:test";
import {MysqlQueryBatch} from "../core/utils/mysqlQueryBatch.ts";
import {assertReadOnlySql, readOnlyStatement} from "../core/utils/mysqlWorkbench.ts";

test("只读批次标出空 IN 列表所在语句及位置", () => {
	const batch = new MysqlQueryBatch("SELECT 1; SELECT * FROM t\nWHERE order_id IN ();");
	assert.equal(assertReadOnlySql(batch.next()!.sql).type, "select");
	const item = batch.next()!;
	assert.throws(() => assertReadOnlySql(item.sql, 2, item.originalSql),
		{statusCode:400, message:/第 2 条语句（第 2 行，第 20 列）.*IN .*不能为空/});
	assert.equal(readOnlyStatement(item.sql), undefined);
});

test("解析失败不泄露原文，仍禁止未经验证的查询与写入", () => {
	assert.throws(() => assertReadOnlySql("SELECT 'private' FROM t WHERE id ="),
		{statusCode:400, message:/^(?!.*private).*无法解析/});
	for (const sql of ["DELETE FROM t", "SELECT SLEEP(1)", "SELECT 1 /*! INTO @x */"]) {
		assert.throws(() => assertReadOnlySql(sql), {statusCode:403});
	}
	for (const sql of ["SELECT 1 WHERE 1 IN (1,2)", "SELECT 1 WHERE 1 IN (SELECT 1)", "SELECT 'in()'"]) {
		assert.equal(assertReadOnlySql(sql).type, "select");
	}
});
