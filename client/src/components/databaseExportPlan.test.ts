import assert from "node:assert/strict";
import {test} from "node:test";
import {exportColumns, moveColumn, type Grid} from "./databaseExportPlan.ts";

const script = {index:0, language:"javascript", typed:true, code:"return data;"} as const;
const grid: Grid = {
	fields:[{name:"id", type:"int"}, {name:"id#2", type:"int"}],
	sourceColumns:["id","id"], rows:[], page:1,
	loadCellText:async () => assert.fail("不应加载额外数据"),
	columns:[
		{index:0, selected:true, alias:"id",
			filter:{...script, mode:"filter"}, transform:{...script, mode:"transform"}},
		{index:1, selected:true, alias:"id#2"}
	]
};

test("调整导出顺序后仍按原列取值，取消导出只移除该列的转换", () => {
	const draft = moveColumn(grid.columns, 0, 1);
	draft[1] = {...draft[1], selected:false};
	const plan = exportColumns(grid, draft);
	assert.equal(plan.error, undefined);
	assert.deepEqual(plan.columns.map(c => c.index), [1,0]);
	assert.equal(plan.columns[1].filter, grid.columns[0].filter);
	assert.equal(plan.columns[1].transform, undefined);
	assert.equal(grid.columns[0].selected, true);
	assert.equal(grid.columns[0].transform?.mode, "transform");
});

test("禁用脚本过滤不影响转换，留空恢复字段名", () => {
	const draft = [{...grid.columns[0], filterOn:false}, {...grid.columns[1], alias:" "}];
	const {columns, error} = exportColumns(grid, draft);
	assert.equal(error, undefined);
	assert.equal(columns[0].filter, undefined);
	assert.equal(columns[0].transform, grid.columns[0].transform);
	assert.equal(columns[1].alias, "id#2");
});

test("名称重复或无导出字段时禁止导出", () => {
	assert.ok(exportColumns(grid, grid.columns.map(c => ({...c, selected:false}))).error);
	assert.ok(exportColumns(grid, grid.columns.map(c => ({...c, alias:" id "}))).error);
	assert.equal(exportColumns(grid, grid.columns.map(c => ({...c, alias:"id", selected:c.index===0}))).error, undefined);
});

test("导出计划忽略表格原始值筛选", () => {
	const draft = grid.columns.map(c => ({...c, values:new Set(["text:1","truncated:head"])}));
	const plan = exportColumns(grid, draft);
	assert.equal(plan.error, undefined);
	assert.ok(plan.columns.every(c => !("values" in c)));
});
