import assert from "node:assert/strict";
import {test} from "node:test";
import {queryExportName} from "./databaseQueryExportName.ts";

test("导出以单表本名命名，保留大小写、引号内字符，忽略别名和投影", () => {
	for (const [sql, expected] of [
		["SELECT * FROM Orders", "Orders"],
		["SELECT COUNT(*) FROM data$log", "data$log"],
		["SELECT COUNT(*) FROM 2020logs", "2020logs"],
		["SELECT COUNT(*) FROM 23db.2020logs l", "2020logs"],
		["SELECT COUNT(*) FROM db.data$join AS x", "data$join"],
		["SELECT COUNT(*) FROM `db`.`物流 表` AS x WHERE x.id IN (1,2) GROUP BY a,b LIMIT 1,2;", "物流 表"],
		["/* FROM b */ SELECT 'JOIN', extract(year FROM now()) FROM fixture.items t ORDER BY id, name", "items"],
		["SELECT x.id FROM `x``y` x", "x`y"],
		["SELECT * FROM `x``y`.`a``t`", "a`t"],
		["(SELECT * FROM `dual`)", "dual"]
	]) assert.equal(queryExportName({statement: 2, sql}), expected, sql);
});

test("无来源或多来源时沿用语句编号，即使只投影其中一张表", () => {
	for (const sql of [
		"SELECT 'from orders'", "SELECT 1 FROM DUAL", "SELECT * FROM a UNION ALL SELECT * FROM b",
		"SELECT a.id FROM a LEFT JOIN b USING (id)", "SELECT a.id FROM a,b", "SELECT * FROM a /*! JOIN b */",
		"WITH t AS (SELECT * FROM a) SELECT * FROM t", "SELECT * FROM (SELECT * FROM a) t",
		"SELECT * FROM a WHERE id IN (SELECT id FROM b)", "SELECT * FROM JSON_TABLE('{}', '$' COLUMNS (x INT PATH '$.x')) AS jt"
	]) assert.equal(queryExportName({statement: 7, sql}), "查询结果-7", sql);
});
