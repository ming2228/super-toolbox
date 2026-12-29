import assert from "node:assert/strict";
import {test} from "node:test";
import {setTimeout as wait} from "node:timers/promises";
import {previewExportRule, processExportBatch} from "../http/databaseExportProcessing.ts";
import {pumpBatches, runDatabaseExport, type ExportPlan} from "../http/databaseExport.ts";
import request from "../http/defaultInstance.ts";
import {quickScript} from "./jsonEditor/quickScript.ts";

const plan:ExportPlan = {
	fields:[{name:"id",type:"bigint"},{name:"obj",type:"json"},{name:"amount",type:"decimal"}],
	columns:[
		{index:1,alias:"obj",selected:false,filter:{index:1,mode:"filter",language:"javascript",typed:true,code:"return data.keep;"}},
		{index:2,alias:"total",selected:true,transform:{index:2,mode:"transform",language:"typescript",typed:true,
			code:"if (index === 502) throw Error(); return {amount:data.plus(1), index};"}},
		{index:0,alias:"id",selected:true}
	],
	discardFilterErrors:true,keepTransformErrors:false,limitBy:"filtered"
};
const batch = {id:2,offset:500,rows:[
	["1",'{"keep":false}',"0.10"],["2",null,"0.25"],["3",'{"keep":true}',"123.40"],["9007199254740999",'{"keep":1}',"9007199254740999.01"]
]};
const signal = new AbortController().signal;
for (const language of ["javascript","typescript"] as const) {
	test(language+" ZEROFILL 脚本输入按数字计算，原值和未处理列保留补零",async()=>{
		const fields = [{name:"id",type:"int"},{name:"code",type:"varchar"},{name:"original",type:"int"}];
		const transform = {index:0,language,typed:true,mode:"transform" as const,
			code:"return [data + 1, row.original + 1, raw, rawRow.original, row.code];"};
		const columns = [{index:0,alias:"id",selected:true,transform},{index:2,alias:"original",selected:true}];
		const input = {id:0,offset:0,rows:[["00007","00009","00000"]]};
		const execute = async (_:string,code:string,source:string)=>({result:await quickScript(language,code,source,[]),logs:[]});
		const output = await processExportBatch(input,{...plan,fields,columns},signal,execute);
		assert.deepEqual(output.rows,[['[8,1,"00007","00000","00009"]','"00000"']]);
		const original = {...columns[0],transform:{...transform,typed:false,code:"return [data,row.original];"}};
		const raw = await processExportBatch(input,{...plan,fields,columns:[original]},signal,execute);
		assert.deepEqual(raw.rows,[['["00007","00000"]']]);
	});
	test(language+" 大浮点数原样导出并保留跨字段精度",async()=>{
		const rows = [["1.0e20","-9007199254740993"],["123.5",null]];
		const fields = [{name:"amount",type:"double"},{name:"other",type:"float"}];
		const columns = fields.map(({name},index)=>({index,alias:name,selected:true,
			transform:{index,language,typed:true,mode:"transform" as const,code:index ? "return row.other;" : "return data;"}}));
		const output = await processExportBatch({id:0,offset:0,rows},{...plan,fields,columns},signal,
			async (_,code,source)=>({result:await quickScript(language,code,source,[]),logs:[]}));
		assert.equal(output.transformErrors,0);
		assert.deepEqual(output.rows,[["100000000000000000000","-9007199254740993"],["123.5","null"]]);
	});
}
test("开启脚本后按原始字段顺序提交全量类型，包含隐藏过滤列",async t=>{
	const post=t.mock.method(request,"post",async()=>({success:false,message:"模拟字段类型变化"}));
	await assert.rejects(runDatabaseExport({connectionId:"id",name:"t",input:{source:"table",session:"s",database:"db",table:"t"}},
		{format:"json",threads:1,plan},signal,()=>{}),/模拟字段类型变化/);
	const {processing}=post.mock.calls[0].arguments[1];
	assert.deepEqual(processing.sourceTypes,["bigint","json","decimal"]);
	assert.deepEqual(processing.columns,["total","id"]);
	assert.equal(processing.projection,undefined);
});
test("拒绝错误的二进制传输格式，防止脚本静默改写原文",async()=>{
	const config:ExportPlan = {...plan,source:"query",fields:[{name:"payload",type:"varbinary"}],
		columns:[{index:0,alias:"payload",selected:true}]};
	for (const value of ["xx4142","0x1","0xGG","0x4Z",""]) {
		await assert.rejects(processExportBatch({id:0,offset:0,rows:[[value]]},config,signal),/二进制/);
	}
});
test("二进制脚本输入按查询和表浏览分别还原，原始导出仍为十六进制",async()=>{
	const execute = async (_lang:string,code:string,source:string) => ({result:await quickScript("javascript",code,source,[]),logs:[]});
	const load = async () => assert.fail("没有长文本");
	const binary = {kind:"binary" as const,bytes:"1"};
	const raw = {id:0,offset:0,rows:[["0x616263","1"],["0xFF","2"],[null,"3"]]};
	const filter = {...plan.columns[0].filter!,index:0,code:"return raw === 'abc';"};
	const transform = {...plan.columns[1].transform!,index:1,code:"return rawRow.payload;"};
	for (const source of ["query","table"] as const) {
		const config:ExportPlan = {...plan,source,fields:[{name:"payload",type:"varbinary"},{name:"id",type:"int"}],
			columns:[{index:0,alias:"payload",selected:true},{index:1,alias:"id",selected:true,transform}]};
		const rows = [{cells:[source === "query" ? "abc" : binary,"1"]},{cells:[binary,"2"]},{cells:[null,"3"]}];
		const result = await processExportBatch(raw,config,signal,execute);
		const preview = await previewExportRule(rows,0,config,transform,signal,load,execute);
		assert.deepEqual(result.rows,[['"0x616263"',source === "query" ? '"abc"' : "null"],['"0xFF"',"null"],["null","null"]]);
		assert.deepEqual([...preview.values.values()],result.rows.map(row=>JSON.parse(row[1])));
		const fail = {...transform,index:0,code:"throw Error();"};
		const keep = {...config,keepTransformErrors:true,columns:[{...config.columns[0],transform:fail}]};
		const fallback = await previewExportRule(rows,0,keep,fail,signal,load,execute);
		assert.equal(fallback.values.get(rows[0]),source === "query" ? "0x616263" : undefined);
		assert.equal(fallback.scope?.has(rows[1]),true);
		assert.equal(fallback.values.has(rows[1]),false);
		assert.deepEqual((await processExportBatch(raw,keep,signal,execute)).rows,[['"0x616263"'],['"0xFF"'],["null"]]);
		config.columns[0].filter=filter;
		const filtered = await processExportBatch(raw,config,signal,execute);
		const viewed = await previewExportRule(rows,0,config,filter,signal,load,execute);
		assert.deepEqual([...viewed.values.keys()],source === "query" ? [rows[0]] : []);
		assert.equal(filtered.rows.length,viewed.values.size);
		assert.equal(filtered.filterErrors,source === "query" ? 1 : 2);
		const opaqueOnly = await processExportBatch({...raw,rows:[raw.rows[1]]},config,signal,execute);
		assert.equal(opaqueOnly.filterErrors,1);
	}
});
test("隐藏列过滤、正常假值与异常隔离，转换按全局行号保留最终类型",async()=>{
	const run = (p:ExportPlan) => processExportBatch(batch,p,signal,async(lang,code,source) => ({
		result:await quickScript(lang === "typescript" ? lang : "javascript",code,source,[]),logs:[]
	}));
	const last = ['{"amount":9007199254741000.01,"index":503}',"9007199254740999"];
	assert.deepEqual(await run(plan),{id:2,rows:[["null","3"],last],filterErrors:1,transformErrors:1});
	const keep = {...plan,discardFilterErrors:false,keepTransformErrors:true};
	assert.deepEqual((await run(keep)).rows, [['{"amount":1.25,"index":501}',"2"],["123.40","3"],last]);
	const original = {index:1,alias:"原始值",selected:true};
	const failed = {...original,alias:"失败",transform:{...plan.columns[1].transform!,index:1,code:"throw Error();"}};
	const text = {...failed,alias:"文本",transform:{...failed.transform,code:'return "null";'}};
	const result = await run({...plan,columns:[original,failed,text]});
	assert.deepEqual(result.rows[1],["null","null",'"null"']);
	assert.equal(result.transformErrors,4);
});

test("导出预览与批处理共用跨页下标、其他列过滤和异常策略",async()=>{
	const execute = async (lang:string,code:string,source:string) => ({
		result:await quickScript(lang === "typescript" ? lang : "javascript",code,source,[]),logs:[]
	});
	const rows = batch.rows.map(cells=>({cells}));
	const load = async () => assert.fail("没有长文本");
	const filter = plan.columns[0].filter!;
	const transform = plan.columns[1].transform!;
	for (const discardFilterErrors of [true,false]) for (const keepTransformErrors of [true,false]) {
		const config = {...plan,discardFilterErrors,keepTransformErrors};
		const result = await processExportBatch(batch,config,signal,execute);
		const preview = await previewExportRule(rows,batch.offset,config,transform,signal,load,execute);
		assert.deepEqual([...preview.values.values()],result.rows.map(([token]) => token === "null" ? null : token));
		const filtered = await previewExportRule(rows,batch.offset,config,filter,signal,load,execute);
		assert.deepEqual([...filtered.values.keys()],rows.slice(discardFilterErrors ? 2 : 1));
	}
	const edited = {...filter,code:"return index === 503;"};
	const preview = await previewExportRule(rows,batch.offset,plan,edited,signal,load,execute);
	assert.deepEqual([...preview.values.keys()],[rows[3]]);
	await assert.rejects(previewExportRule(rows.slice(0,1),batch.offset,plan,{...transform,code:"return ("},signal,load,execute));
});

test("单线程合并提交与读取，等待下一批时不重复提交", async t=>{
	const calls = [];
	t.mock.method(request,"post",async(url,body) => {
		assert.equal(url,"job/next");
		calls.push(body);
		return {success:true,result:calls.length===2 ? {waiting:true} : body.id===2 ? {done:true} : {...batch,id:body.id}};
	});
	const response = (id:number) => ({id,rows:[[String(id)]],filterErrors:0,transformErrors:0});
	await pumpBatches("job",plan,1,signal,async batch => response(batch.id),true);
	assert.deepEqual(calls,[{id:0},{id:1,submit:response(0)},{id:1},{id:2,submit:response(1)}]);
});

test("按最大线程数并发，顺序写回，达到上限后停止提交", async t=>{
	let next=0, active=0, peak=0;
	const submitted:number[]=[];
	t.mock.method(request,"post",async(url,body)=>{
		if (url.endsWith("/next")) return {success:true,result:next<8?{...batch,id:next++}:{done:true}};
		submitted.push(body.id);
		return {success:true,result:{done:body.id===3}};
	});
	await pumpBatches("job",plan,3,signal,async b=>{
		peak=Math.max(peak,++active);
		await wait(b.id===0 ? 30 : 2);
		active--;
		return {id:b.id,rows:[],filterErrors:0,transformErrors:0};
	});
	assert.equal(peak,3);
	assert.deepEqual(submitted,[0,1,2,3]);
});

for (const done of [true,false]) for (const failure of ["读取","处理"]) {
	test(`后续批次${failure}先失败，前一批${done ? "达到上限则忽略" : "未达到上限则上报"}`,async t=>{
		const submitted:number[]=[];
		const release=Promise.withResolvers<void>();
		t.mock.method(request,"post",async(url,body)=>{
			if (url.endsWith("/next")) {
				if (body.id===1 && failure==="读取") {
					release.resolve();
					return {success:false,message:"读取失败"};
				}
				return {success:true,result:body.id<2 ? {...batch,id:body.id} : {done:true}};
			}
			submitted.push(body.id);
			return {success:true,result:{done}};
		});
		const pumping=pumpBatches("job",plan,2,signal,async b=>{
			if (b.id===1) {
				release.resolve();
				throw Error("处理失败");
			}
			await release.promise;
			await wait(0);
			return {id:b.id,rows:[["1"]],filterErrors:0,transformErrors:0};
		});
		if (done) await pumping;
		else await assert.rejects(pumping,{message:failure+"失败"});
		assert.deepEqual(submitted,[0]);
	});
}
