import {test} from "node:test";
import assert from "node:assert/strict";
import {batchInputs,loadScriptTexts,decodeBatch,evaluate,fieldsFor,needsRun,passingRows,refreshEvaluation,sameScriptRun,type Rule} from "./databaseScripts.ts";
import {batchSource} from "./jsonEditor/databaseBatch.ts";
import {quickScript} from "./jsonEditor/quickScript.ts";

const fields = fieldsFor(["BIGINT UNSIGNED","JSON","DECIMAL(18,2)","VARCHAR","DATETIME"].map((mysqlType,i) =>
	({filterName:["id","props","amount","props","created"][i],mysqlType})));
const rows = [
	{cells:["9007199254740995",'{"id":9007199254740999}',"1.20","0","2026-12-27 10:20:30.123456"]},
	{cells:["2",null,"0.00","{}","2026-12-27 10:20:30"]},
];
const rule: Rule = {mode:"transform", language:"javascript", typed:true, index:1, code:"return data.id + row.id;"};
async function run(r:Rule,scope?:Set<typeof rows[number]>) {
	const [input]=batchInputs(rows,fields,r,scope);
	const code=batchSource(r.language,r.code,r.mode);
	return decodeBatch(await quickScript("javascript",code,input.source,[]),input.included,r.mode);
}

test("a failed transform blocks retries only for the same raw filter candidates",()=>{
	const rules=[{...rule,source:rows,evaluation:{logs:[],values:new Map(),scope:new Set()}}];
	const failed={source:rows,rules,candidates:rows};
	assert.equal(sameScriptRun(failed,rows,rules,rows.slice()),true);
	assert.equal(sameScriptRun(failed,rows,rules,rows.slice(1)),false);
	assert.equal(sameScriptRun(failed,rows,rules.slice(),rows),false);
	assert.equal(sameScriptRun(failed,rows.slice(),rules,rows),false);
});

test("typed rows preserve keys, decimal scale, dates, duplicate fields and exact nested JSON",async()=>{
	const before=structuredClone(rows);
	assert.deepEqual([...await run(rule)],[[rows[0],"18014398509481994"]]);
	assert.equal((await run({...rule,code:'return row.amount.times(3).toFixed(2) + "/" + rawRow.amount + "/" + row["props#2"] + "/" + row.created;'})).get(rows[0]),
		"3.60/1.20/0/2026-12-27 10:20:30.123456");
	assert.equal((await run({...rule,typed:false,code:'return data === raw && typeof row.id === "string";'})).get(rows[0]),"true");
	assert.deepEqual(rows,before);
});

test("a filter excludes rows before transformation, preserving source indexes and restoring coverage on clear",async()=>{
	const filter:Rule={...rule,mode:"filter",code:"return data === null;"};
	const values=await run(filter);
	const scope=passingRows(rows,[{...filter,source:rows,evaluation:{logs:[],values}}]);
	const converted=await run({...rule,code:"return index;"},scope);
	assert.deepEqual([...converted],[[rows[1],"1"]]);
	const applied={...rule,source:rows,evaluation:{logs:[],values:converted,scope}};
	assert.equal(needsRun(applied,rows,scope),false);
	assert.equal(needsRun(applied,rows,new Set(rows)),true);
	assert.equal(needsRun(applied,rows.slice(),scope),true);
});

test("transform retains null and false, hides undefined and exceptions, rejects syntax errors",async()=>{
	for (const [code,value] of [["return null;",null],["return false;","false"],["return 0;","0"],['return "";',""]] as const) {
		assert.equal((await run({...rule,code})).get(rows[0]),value);
	}
	assert.equal((await run({...rule,code:"return data.missing;"})).size,0);
	await assert.rejects(run({...rule,code:"return data.;"}));
});

test("refreshing an opaque page retains originals for transforms and rejects rows for filters",async()=>{
	const columns = [{name:"id",type:"int"},{name:"payload",type:"varbinary"}];
	const page = ["1","2"].map(id => ({cells:[id,{kind:"binary" as const,bytes:"3"}]}));
	const scope = new Set(page);
	const signal = new AbortController().signal;
	const load = async () => assert.fail("no text to load");
	const transform = {...rule,code:"return 1;"};
	await assert.rejects(evaluate(page,columns,transform,signal,load,scope),/二进制/);
	const evaluation = await refreshEvaluation(page,columns,transform,signal,load,scope);
	const applied = {...transform,source:page,evaluation};
	assert.equal(needsRun(applied,page,scope),false);
	assert.deepEqual(passingRows(page,[applied]),scope);
	assert.equal(evaluation.values.size,0);
	const filter = {...transform,mode:"filter" as const};
	const filtered = await refreshEvaluation(page,columns,filter,signal,load);
	assert.equal(passingRows(page,[{...filter,source:page,evaluation:filtered}]).size,0);
});

test("wide batches keep the original row index and skip incomplete cells",()=>{
	const wide = "a".repeat(500000);
	const [first,second] = [...batchInputs([{cells:[wide]},{cells:[{kind:"binary",bytes:"16"}]},{cells:[wide]}],
		[{name:"name",type:"varchar"}],{...rule,index:0})];
	assert.equal(JSON.parse(first.source)[0].index,0);
	assert.equal(JSON.parse(second.source)[0].index,2);
});

test("scripts resolve long fields in scope without confusing them with SQL NULL",async()=>{
	const input = [
		{cells:["1",{kind:"truncated" as const,text:"partial",textId:"a"}]},
		{cells:["2",null]},
		{cells:["3",{kind:"truncated" as const,text:"partial",textId:"skip"}]}
	];
	const scope=new Set(input.slice(0,2));
	const signal=new AbortController().signal;
	const text='{"id":9007199254740999}';
	const loaded=await loadScriptTexts(input,signal,async id=>{
		assert.equal(id,"a");
		return {success:true,result:{text},code:200,message:""};
	},scope);
	const filter:Rule={...rule,index:0,mode:"filter",code:"return rawRow.props === null;"};
	const [batch]=batchInputs(input,fields.slice(0,2),filter,scope,0,loaded);
	const result=await quickScript("javascript",batchSource(filter.language,filter.code,filter.mode),batch.source,[]);
	assert.deepEqual([...decodeBatch(result,batch.included,filter.mode).keys()],[input[1]]);
	const [direct]=batchInputs(input,fields.slice(0,2),rule,scope,0,loaded);
	assert.equal(JSON.parse(direct.source)[0].raw,text);
	assert.equal(typeof input[0].cells[1],"object");
	assert.throws(()=>[...batchInputs(input,fields.slice(0,2),filter,scope)],/长文本/);
	await assert.rejects(loadScriptTexts(input,signal,async()=>({success:false,code:404,message:"已过期"}),scope),/已过期/);
});
