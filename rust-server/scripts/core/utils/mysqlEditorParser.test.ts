import assert from "node:assert/strict";
import {test} from "node:test";
import {validateMysqlQueryEditor} from "./mysqlQueryDiagnostics.js";
import {mysqlColumnDefinition, mysqlHoverReference, mysqlTableReference} from "./mysqlTableReference.js";

const table = {table: "sku_attr_shop"};

test("a nonreserved type column keeps diagnostics, hover and table navigation in sync", () => {
	const sql = "SELECT name FROM sku_attr_shop WHERE type = 4 AND name != '中文' GROUP BY name;";
	assert.deepEqual(validateMysqlQueryEditor(sql), []);
	const from = sql.indexOf(table.table);
	assert.deepEqual(mysqlTableReference(sql, from), table);
	assert.deepEqual(mysqlHoverReference(sql, from), {kind: "table", table, from, to: from + table.table.length});
	for (const {index, 0: name} of sql.matchAll(/name|type/g)) {
		assert.deepEqual(mysqlHoverReference(sql, index), {
			kind: "column", name, tables: [table], from: index, to: index + name.length
		});
	}
});

test("qualified and quoted identifiers retain their spelling and UTF-16 ranges across statements", () => {
	const sql = "SELECT '😀;';\n/* 😀 */ SELECT s.TyPe FROM sku_attr_shop s WHERE `type` = 4 AND s . `na``me` <> '中文';";
	assert.deepEqual(validateMysqlQueryEditor(sql), []);
	for (const [token, name] of [["TyPe", "TyPe"], ["`type`", "type"], ["`na``me`", "na`me"]] as const) {
		const from = sql.indexOf(token);
		assert.deepEqual(mysqlHoverReference(sql, from + 1), {
			kind: "column", name, tables: [table], from, to: from + token.length
		});
	}
	assert.equal(mysqlColumnDefinition("CREATE TABLE t (`type` int NOT NULL)", "type"), "`type` int NOT NULL");
});

test("strings and comments never supply identifiers, and TYPE remains a resource group keyword", () => {
	const sql = "SELECT 'type', name FROM db . /* type = 4 */ `sku_attr_shop` WHERE type = 'type'; -- type";
	assert.deepEqual(validateMysqlQueryEditor(sql), []);
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf(table.table)), {database: "db", ...table});
	for (const {index} of sql.matchAll(/type/g)) {
		if (index === sql.indexOf("type = '")) continue;
		assert.equal(mysqlHoverReference(sql, index), undefined);
		assert.equal(mysqlTableReference(sql, index), undefined);
	}
	assert.deepEqual(validateMysqlQueryEditor("CREATE RESOURCE GROUP rg TYPE = USER"), []);
});

test("reports actual syntax errors in the right statement after a type column", () => {
	const sql = "SELECT type FROM sku_attr_shop;\nSELECT '😀' FROM sku_attr_shop WHERE type = ;";
	const errors = validateMysqlQueryEditor(sql);
	assert.equal(errors.length, 1);
	assert.equal(errors[0]!.from, sql.indexOf("="));
	assert.equal(errors[0]!.to, sql.indexOf("=") + 1);
	assert.deepEqual(mysqlTableReference(sql, sql.indexOf(table.table)), table);
	assert.ok(validateMysqlQueryEditor("SELECT type FROM sku_attr_shop WHERE type = 'oops;").length);
});
