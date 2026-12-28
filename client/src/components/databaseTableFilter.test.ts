import assert from "node:assert/strict";
import test from "node:test";
import {filterSql, filterSummary, prepareFilter} from "./databaseTableFilter.ts";

test("组合筛选保留字面量，切换到 NULL 后不提交旧输入", () => {
	const {where} = prepareFilter("any", [
		{column: "name", op: "contains", values: [" %_ ", "old"]},
		{column: "id", op: "between", values: ["1", "10"]},
		{column: "status", op: "null", values: ["old", "old"]}
	]);
	assert.deepEqual(where?.conditions.map(c => "values" in c && c.values), [[" %_ "], ["1", "10"], []]);
	assert.equal(filterSummary({where}), "name 包含「 %_ 」 或 id 介于（含）「1」 至 「10」 或 status 是 NULL");
});

test("无条件不生成筛选，单行缺值、多条件缺值和不完整区间禁止执行", () => {
	const blank = {column: "name", op: "contains" as const, values: ["", ""]};
	assert.deepEqual(prepareFilter("all", []), {});
	assert.deepEqual(prepareFilter("any", []), {});
	assert.ok(prepareFilter("all", [blank]).error);
	assert.ok(prepareFilter("all", [blank, blank]).error);
	assert.ok(prepareFilter("all", [{column: "id", op: "between", values: ["0", ""]}]).error);
	assert.equal(filterSummary({filterColumn: "name", filter: "abc"}), "name 包含「abc」");
});

test("SQL 预览明确 AND 优先级，保留括号和字面值", () => {
	const a = {column:"a", op:"eq" as const, values:["1"]};
	const b = {column:"b", join:"or" as const, op:"in" as const, values:["O'Brien", "x?"]};
	const c = {column:"c", join:"and" as const, op:"notIn" as const, values:["3","4"]};
	const mixed = prepareFilter("all", [a,b,c]).where!;
	assert.equal(filterSql(mixed), "WHERE `a` = '1' OR (`b` IN ('O''Brien', 'x?') AND `c` NOT IN ('3', '4'))");
	const grouped = prepareFilter("all", [{mode:"all", conditions:[a,b]},c]).where!;
	assert.equal(filterSql(grouped), "WHERE (`a` = '1' OR `b` IN ('O''Brien', 'x?')) AND `c` NOT IN ('3', '4')");
	assert.equal(filterSummary({where:grouped}), "(a 等于「1」 或 b 属于 (IN)「O'Brien」、「x?」) 且 c 不属于 (NOT IN)「3」、「4」");
	assert.equal(filterSql(prepareFilter("all", [{...a, column:"a`b", values:["a\\b"]}]).where!),
		"WHERE `a``b` = CONVERT(X'615c62' USING utf8mb4)");
});

test("分组共用条件限额，空分组和过长列表不能提交", () => {
	const a = {column:"a", op:"in" as const, values:Array(100).fill("1")};
	assert.ok(prepareFilter("all", [a]).where);
	assert.ok(prepareFilter("all", [{...a, values:[]}]).error);
	assert.ok(prepareFilter("all", [{...a, values:[...a.values,"2"]}]).error);
	assert.ok(prepareFilter("all", [{mode:"all",conditions:[]}]).error);
	assert.ok(prepareFilter("all", [a,{mode:"all",conditions:Array(20).fill(a)}]).error);
});
