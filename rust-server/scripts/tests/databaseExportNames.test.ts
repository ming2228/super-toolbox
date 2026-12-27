import assert from "node:assert/strict";
import {test} from "node:test";
import {readOnlyStatement} from "../core/utils/mysqlWorkbench.ts";
import {exportLayout} from "../storage/exportLayout.js";
import {defaultExportNames} from "../../../client/src/components/databaseExportPlan.ts";
import {fieldsFor} from "../../../client/src/components/databaseScripts.ts";
import {uniqueFieldNames} from "../../../shared/databaseFieldNames.ts";

test("脚本列名保留真实后缀和与空列占位符同名的字段", () => {
	const labels = ["id","id","id#2","id","","列5","__proto__"];
	const expected = ["id","id#3","id#2","id#4","列5#2","列5","__proto__"];
	assert.deepEqual(uniqueFieldNames(labels),expected);
	assert.deepEqual(fieldsFor(labels.map(filterName=>({filterName}))).map(f=>f.name),expected);
});

function names(sql:string, columns:string[]) {
	const ast = readOnlyStatement(sql);
	assert.ok(ast);
	return defaultExportNames(columns,exportLayout(ast));
}

test("联表通配符只限定同名字段，保留唯一字段", () => {
	const columns = ["id","created","shop_id","id","name","created"];
	const expected = ["o.id","o.created","shop_id","s.id","name","s.created"];
	for (const fields of ["*", "o.*,s.*"]) {
		assert.deepEqual(names("SELECT "+fields+" FROM orders AS o LEFT JOIN shops s ON s.id=o.shop_id",columns),expected);
	}
	assert.deepEqual(names("SELECT * FROM orders JOIN shops ON orders.shop_id=shops.id",columns),
		["orders.id","orders.created","shop_id","shops.id","name","shops.created"]);
});

test("自连接、字段别名、混合通配符和保留名称不覆盖", () => {
	assert.deepEqual(names("SELECT a.id,b.id,a.name AS title FROM users a JOIN users b ON a.id=b.parent_id",
		["id","id","title"]),["a.id","b.id","title"]);
	assert.deepEqual(names("SELECT a.*,b.id FROM users a JOIN users b ON a.id=b.parent_id",
		["id","name","id"]),["a.id","name","b.id"]);
	assert.deepEqual(names("SELECT a.id,b.id,1 AS `a.id` FROM foo a JOIN bar b ON a.id=b.id",
		["id","id","a.id"]),["foo.id","b.id","a.id"]);
});

test("来源不明确时使用无冲突数字后缀", () => {
	assert.deepEqual(defaultExportNames(["id","id","id_2","id","__proto__"]),["id","id_3","id_2","id_4","__proto__"]);
	assert.deepEqual(names("SELECT * FROM t a JOIN u b ON a.id=b.id JOIN v c ON a.id=c.id",
		["id","x","id","x","id"]),["a.id","x","b.id","x_2","c.id"]);
	assert.deepEqual(names("SELECT 1 AS x,2 AS x",["x","x"]),["x","x_2"]);
});
