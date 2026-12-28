import assert from "node:assert/strict";
import test from "node:test";
import {filterSummary, prepareFilter} from "./databaseTableFilter.ts";

test("组合筛选保留字面量，切换到 NULL 后不提交旧输入", () => {
	const {where} = prepareFilter("any", [
		{column: "name", op: "contains", values: [" %_ ", "old"]},
		{column: "id", op: "between", values: ["1", "10"]},
		{column: "status", op: "null", values: ["old", "old"]}
	]);
	assert.deepEqual(where?.conditions.map(c => c.values), [[" %_ "], ["1", "10"], []]);
	assert.equal(filterSummary({where}), "name 包含「 %_ 」 或 id 介于（含）「1」 至 「10」 或 status 是 NULL");
});

test("单个空包含条件清除筛选，多条件缺值和不完整区间禁止执行", () => {
	const blank = {column: "name", op: "contains" as const, values: ["", ""]};
	assert.deepEqual(prepareFilter("all", [blank]), {});
	assert.ok(prepareFilter("all", [blank, blank]).error);
	assert.ok(prepareFilter("all", [{column: "id", op: "between", values: ["0", ""]}]).error);
	assert.equal(filterSummary({filterColumn: "name", filter: "abc"}), "name 包含「abc」");
});
