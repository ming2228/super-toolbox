import test from "node:test";
import assert from "node:assert/strict";
import {databaseRowNumber,previewRows,restoredResult,resultCellsForCopy} from "./databasePreview.ts";
import {passingRows, type Evaluated} from "./databaseScripts.ts";

const rows = ["A","B","C","D"].map(v => ({cells:[v]}));
test("恢复单页按请求页或刷新实际回退页编号，不恢复原批次的翻页权限",()=>{
	const page = {columns:["name"],columnTypes:["varchar"],rows:[["A"]],hasNext:true,truncated:false,pendingTransaction:false};
	const result = restoredResult(1,3,page);
	assert.equal(databaseRowNumber(result.restoredPage!,0),1001);
	assert.equal(result.hasNext,undefined);
	const refresh = restoredResult(1,3,{page:2,result,elapsedMs:10,pendingTransaction:false});
	assert.equal(previewRows(rows,refresh.restoredPage!,0)[0].number,501);
	assert.equal(refresh.summary,"已恢复第 2 页");
});
const filter:Evaluated = {
	mode:"filter",typed:true,language:"javascript",code:"return data !== 'B';",index:0,source:rows,
	evaluation:{logs:[],values:new Map(rows.filter(row => row.cells[0]!=="B").map(row => [row,null]))}
};
const transform:Evaluated = {
	...filter,mode:"transform",evaluation:{logs:[],values:new Map([[rows[0],null],[rows[3],""]])}
};

test("复制过滤结果和转换回退值只读取输出列的完整文本，保留成功转换的 NULL 和空字符串",async()=>{
	const source = ["a","skip","a","empty"].map(textId => ({cells:[
		{kind:"truncated" as const,text:"部分",textId}, {kind:"truncated" as const,text:"其他列"}
	]}));
	const [a,skip,again,empty] = source;
	const signal = new AbortController().signal;
	const reads:string[] = [];
	const load = async (id:string) => {
		reads.push(id);
		return {success:true as const,result:{text:"部分\n完整"},message:"",code:200};
	};
	const values = new Map([[a,null],[again,null]]);
	assert.deepEqual(await resultCellsForCopy({...filter,source,evaluation:{logs:[],values}},1,signal,load),
		["部分\n完整","部分\n完整"]);
	assert.deepEqual(reads,["a"]);
	const rule = {...transform,source,evaluation:{logs:[],scope:new Set([a,again,empty]),values:new Map([[again,null],[empty,""],[skip,"隐藏"]])}};
	assert.deepEqual(await resultCellsForCopy(rule,1,signal,load),["部分\n完整",null,""]);
	assert.deepEqual(reads,["a","a"]);
	await assert.rejects(resultCellsForCopy(rule,1,signal,async()=>({success:false,code:404,message:"已过期"})),/已过期/);
	await assert.rejects(resultCellsForCopy({...rule,index:1},1,signal,load),/缺少读取标识/);
});

test("main grid, source and filtered preview share original cross-page numbers",()=>{
	assert.equal(databaseRowNumber(1,0),1);
	assert.deepEqual(previewRows(rows,2,0).map(r=>r.number),[501,502,503,504]);
	assert.deepEqual(previewRows(rows,2,0,filter.evaluation.values).map(r=>r.number),[501,503,504]);
});

test("only filters hide rows; a failed conversion preserves its original, successful null and empty string remain distinct",()=>{
	const scope=passingRows(rows,[filter,transform]);
	assert.deepEqual([...scope],[rows[0],rows[2],rows[3]]);
	assert.deepEqual(previewRows(rows,2,0,transform.evaluation.values,scope),[
		{number:501,original:"A",converted:null},
		{number:503,original:"C",converted:"C"},
		{number:504,original:"D",converted:""}
	]);
});
