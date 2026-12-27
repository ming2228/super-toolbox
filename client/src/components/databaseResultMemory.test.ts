import {test} from "node:test";
import assert from "node:assert/strict";
import {filtersForColumns, pageColumnTypes, resultMemories, savedRows, type AppliedEdits} from "./databaseResultMemory.ts";
import {fieldsFor, needsRun, passingRows, type Evaluated} from "./databaseScripts.ts";

test("重访已清空的分页沿用最近列类型，保留过滤和转换脚本的字段签名", () => {
	const initial = ["int", "varchar"];
	const latest = ["bigint", "varchar"];
	const signature = (types?: string[]) => JSON.stringify(fieldsFor(["id", "name"].map((filterName, i) =>
		({filterName, mysqlType: types?.[i]}))));
	const empty = {rows: [], columnTypes: []};
	assert.equal(signature(pageColumnTypes(empty, latest, initial)), signature(latest));
	assert.equal(signature(pageColumnTypes(empty, undefined, initial)), signature(initial));
	assert.equal(pageColumnTypes({...empty, columnTypes: initial}, latest, initial), initial);
	assert.equal(pageColumnTypes({rows: [["1"]], columnTypes: latest}, initial, initial), latest);
});

test("刷新或切回标签时仅在结果列签名相同时恢复原始值过滤", () => {
	const [memory] = resultMemories([{statement: 1, part: 1, summary: ""}]);
	const columns = [{filterName: "id", mysqlType: "int"}, {filterName: "name", mysqlType: "varchar"}];
	const saved = {...filtersForColumns(columns), values: new Map([[0, new Set(["1"])]])};
	memory.filters = saved;
	assert.equal(filtersForColumns([...columns], memory.filters), saved);
	for (const changed of [[...columns].reverse(), columns.slice(1), [{...columns[0], filterName: "age"}, columns[1]],
		[{...columns[0], mysqlType: "varchar"}, columns[1]]]) {
		const reset = filtersForColumns(changed, memory.filters);
		assert.equal(reset.values.size, 0);
		assert.equal(filtersForColumns(columns, reset).values.size, 0);
	}
});

test("切回同一批次结果保留过滤范围和转换值，其他结果和新批次独立", () => {
	const results = [1, 2].map(statement => ({
		statement, part: 1, summary: "", columns: ["id"], rows: [["1"], ["2"]], editIds: ["a", "b"]
	}));
	const [first, second] = resultMemories(results);
	const source = results[0];
	const rows = source.rows.map((cells, index) => ({cells, index}));
	const applied: AppliedEdits = new Map();
	first.snapshot = {source, applied, rows};
	first.filters = {...filtersForColumns([{filterName: "id"}]), values: new Map([[0, new Set(["2"])]])};
	const filter: Evaluated = {
		index: 0, mode: "filter", language: "javascript", typed: true, code: "return data > 1;", source: rows,
		evaluation: {logs: [], values: new Map([[rows[1], null]])}
	};
	const transform: Evaluated = {
		...filter, mode: "transform", code: "return Math.random();",
		evaluation: {logs: [], values: new Map([[rows[1], "0.234"]]), scope: new Set([rows[1]])}
	};
	first.scripts = {signature: "id", rules: [filter, transform]};
	assert.deepEqual(second, {});
	assert.deepEqual(resultMemories(results)[0], {});
	const restored = savedRows(first, source, new Map([["other", null]]))!;
	assert.equal(restored, rows);
	const scope = passingRows(restored, first.scripts.rules);
	assert.deepEqual([...scope], [rows[1]]);
	assert.equal(needsRun(transform, restored, scope), false);
	assert.equal(transform.evaluation.values.get(restored[1]), "0.234");
	assert.equal(savedRows(first, {...source}, applied), undefined);
	assert.equal(savedRows(first, source, new Map([["a", null]])), undefined);
});
