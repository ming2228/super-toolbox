import assert from "node:assert/strict";
import {test} from "node:test";
import {BlobReader, TextWriter, ZipReader} from "@zip.js/zip.js";
import type {LoopResult} from "../../../../shared/httpClientLoop.ts";
import {loopExportPaths, loopJson, loopWorkbook} from "./LoopExport.ts";

function row(iteration: number, body = JSON.stringify({data:{items:[{id: "00" + iteration}], count:0, ok:false}})): LoopResult {
	return {iteration, startedAt:0, durationMs:12, status:200, assertionStatus:"passed", state:"finished",
		variables:{i:iteration-1}, postVariables:{i:iteration}, error:null, response:null, partialResponse:{body}, truncated:false};
}

const options = {count:1, includeBody:true, signal:new AbortController().signal, paths:[],
	read: async (i: number) => row(i), progress: () => {}};

async function sheet(blob: Blob) {
	assert.equal(blob.type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
	const reader = new ZipReader(new BlobReader(blob), {useWebWorkers:false});
	try {
		const entries = await reader.getEntries();
		assert.deepEqual(entries.map(e => e.filename), ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml",
			"xl/_rels/workbook.xml.rels", "xl/worksheets/sheet1.xml"]);
		return await entries[4].getData!(new TextWriter(), {checkSignature:true});
	} finally { await reader.close(); }
}

test("exports all completed iterations across pages with ordered JSON columns", async () => {
	const paths = loopExportPaths(" $.data.items[0].id\n$.data.count，$.data.ok, $.data.count\n$.data.missing");
	assert.deepEqual(paths, ["$.data.items[0].id","$.data.count","$.data.ok","$.data.missing"]);
	assert.throws(() => loopExportPaths("$.data[bad]"), /无效/);
	const done: number[] = [];
	const xml = await sheet(await loopWorkbook({...options, count:141, includeBody:false, paths, progress:n => done.push(n)}));
	assert.equal(done.at(-1),141);
	assert.equal(xml.match(/<row /g)?.length,142);
	assert.match(xml, /<c r="A142"><v>141<\/v>/);
	assert.match(xml, /<c r="K142"[^>]*><is><t[^>]*>00141<\/t>/);
	assert.match(xml, />0<\/t>.*>false<\/t>.*<c r="N142"[^>]*><is><t[^>]*>提取失败<\/t>/);
	assert.doesNotMatch(xml,/响应正文|"items"/);
});

test("keeps error details, partial bodies and long text without introducing formulas or broken surrogate pairs", async () => {
	const body = "=" + "x".repeat(32765) + "🌿<&\u0000";
	const xml = await sheet(await loopWorkbook({...options, count:2, paths:["$.id"],
		read: async i => i === 1 ? {...row(i,body), state:"error", error:"请求失败", truncated:true} :
			{...row(i), state:"stopped", partialResponse:undefined, status:null}}));
	assert.match(xml, /响应正文（续 2）/);
	assert.match(xml, /请求失败.*>是<\/t>.*响应不是有效 JSON.*>=xxx.*🌿&lt;&amp;_x0000_/);
	assert.match(xml, /终止.*无响应正文/);
	assert.doesNotMatch(xml, /<f>|�/);
});

test("aborts between batches and rejects incomplete or unavailable runs", async () => {
	const controller = new AbortController();
	let reads = 0;
	await assert.rejects(loopWorkbook({...options,count:8, signal:controller.signal,
		read:async i => {reads++; return row(i);}, progress:() => controller.abort()}), {name:"AbortError"});
	assert.equal(reads,4);
	await assert.rejects(loopWorkbook({...options,read:async () => row(2)}), /尚不可用/);
	await assert.rejects(loopWorkbook({...options,read:async () => { throw new Error("任务已清理"); }}), /已清理/);
	await assert.rejects(loopWorkbook({...options,count:0}), /Excel/);
});

test("preserves numeric literals for full bodies, selected fields, merged rows and Excel", async () => {
	const body = '{"items":[{"id":9007199254740993,"v":1e400,"amount":0.1234567890123456789}]}';
	const read = async (i:number) => row(i, body);
	const settings = {...options, read, pretty:false, skipFailed:false};
	const full = await loopJson({...settings,mode:"body"});
	assert.equal(await full.blob.text(), "[" + body + "]");
	const paths = ["$.items.0.id"];
	const fields = await loopJson({...settings,mode:"fields",paths});
	assert.equal(await fields.blob.text(), "[9007199254740993]");
	const merged = await loopJson({...settings, mode:"merge", paths:["$.items"], itemPaths:["$.id","$.v","$.id.value"]});
	assert.equal(await merged.blob.text(), '[{"$.id":9007199254740993,"$.v":1e400,"$.id.value":null}]');
	const xml = await sheet(await loopWorkbook({...settings,paths,includeBody:false}));
	assert.match(xml, />9007199254740993<\/t>/);
});

test("complete bodies remain exportable when request or logs were truncated", async () => {
	const read = async (i:number) => ({...row(i), truncated:true, partialResponse:{body:'{"id":42}',truncated:false}});
	const result = await loopJson({...options, read, mode:"body", pretty:false, skipFailed:false});
	assert.equal(await result.blob.text(), '[{"id":42}]');
	const xml = await sheet(await loopWorkbook({...options, read, paths:["$.id"],includeBody:false}));
	assert.match(xml, />是<\/t>.*>42<\/t>/);
});

const jsonOptions = {...options, pretty:true, skipFailed:true, mode:"merge" as const, paths:["$.data.items"]};

test("取消生成后忽略迟到的响应，不再读取后续轮次，同一配置可重试", async () => {
	const controller = new AbortController();
	const reads: number[] = [];
	const config = {...jsonOptions, count:5, itemPaths:["$.id"], read:async (i:number) => {
		reads.push(i);
		return row(i);
	}};
	const pending = loopJson({...config, signal:controller.signal});
	controller.abort();
	await assert.rejects(pending, {name:"AbortError"});
	assert.ok(reads.length > 0 && reads.length < config.count);
	const result = await loopJson(config);
	assert.deepEqual(JSON.parse(await result.blob.text()), ["001","002","003","004","005"]);
});

test("merges paged JSON arrays in iteration order including empty pages, duplicates and nested values", async () => {
	const pages = [[1, false, null], [], [{id:"0003"}, [1,2]], ["中文"], [1]];
	const result = await loopJson({...jsonOptions, count:pages.length,
		read:async i => row(i, JSON.stringify({data:{items:pages[i-1]}}))});
	assert.equal(result.blob.type, "application/json");
	assert.equal(result.size, 7);
	assert.deepEqual(JSON.parse(await result.blob.text()),pages.flat());
	const root = await loopJson({...jsonOptions,paths:["$"],pretty:false,count:2,read:async i=>row(i,"[1,2]")});
	assert.equal(await root.blob.text(),"[1,2,1,2]");
});

test("JSON body and field modes retain JSON types and distinguish missing fields", async () => {
	const full = await loopJson({...jsonOptions,mode:"body",read:async i=>row(i,"[false,0]")});
	assert.deepEqual(JSON.parse(await full.blob.text()),[[false,0]]);
	const fields = await loopJson({...jsonOptions,mode:"fields",paths:["$.data.ok","$.data.count","$.data.missing","$.data.items[0].id"]});
	assert.deepEqual(JSON.parse(await fields.blob.text()),[{"$.data.ok":false,"$.data.count":0,"$.data.missing":null,"$.data.items[0].id":"001"}]);
});

test("JSON distinguishes failures, wrong paths, invalid JSON, truncation and cancellation", async () => {
	const read = async (i:number) => i===2 ? {...row(i,"oops"),state:"error" as const} : row(i);
	const out = await loopJson({...jsonOptions,count:3,read});
	assert.equal(out.skipped,1);
	assert.deepEqual(JSON.parse(await out.blob.text()),[{id:"001"},{id:"003"}]);
	await assert.rejects(loopJson({...jsonOptions,count:3,read,skipFailed:false}), /第 2 轮.*JSON/);
	await assert.rejects(loopJson({...jsonOptions,paths:["$.data.count"]}), /第 1 轮.*不是数组/);
	await assert.rejects(loopJson({...jsonOptions,read:async i=>({...row(i),truncated:true})}), /截断/);
	await assert.rejects(loopJson({...jsonOptions,signal:AbortSignal.abort()}), {name:"AbortError"});
	await assert.rejects(loopJson({...jsonOptions,mode:"fields",paths:[]}), /至少/);
	await assert.rejects(loopJson({...jsonOptions,read:async i=>({...row(i),state:"error"})}), /均已跳过/);
});

test("merged arrays project fields relative to each item and preserve order, nulls and falsey values", async () => {
	const pages = [[{id:0, user:{name:""}, ok:false}, {id:2,user:null}],[],[null,{id:3,ok:true}]];
	const output = await loopJson({...jsonOptions, count:3, itemPaths:["$.id","$.user.name","$.ok"],
		read:async i => row(i,JSON.stringify({data:{items:pages[i-1]}}))});
	assert.deepEqual(JSON.parse(await output.blob.text()),[
		{"$.id":0,"$.user.name":"","$.ok":false}, {"$.id":2,"$.user.name":null,"$.ok":null},
		{"$.id":null,"$.user.name":null,"$.ok":null}, {"$.id":3,"$.user.name":null,"$.ok":true}
	]);
});

test("failed extraction preserves other rounds for fields and merged items", async () => {
	const read = async (i:number) => i === 1 ? row(i,"not JSON") : i === 2 ? {...row(i),truncated:true} :
		i === 3 ? row(i,"{}") : row(i);
	const merged = await loopJson({...jsonOptions,count:4,read,itemPaths:["$.id"]});
	assert.deepEqual(JSON.parse(await merged.blob.text()),[null,null,null,"004"]);
	const selected = await loopJson({...jsonOptions,count:4,read,mode:"fields",paths:["$.data.count"]});
	assert.deepEqual(JSON.parse(await selected.blob.text()),[null,null,null,0]);
});

test("Excel marks missing fields and invalid responses but preserves explicit null, false, zero and empty strings", async () => {
	const xml = await sheet(await loopWorkbook({...options, count:2, includeBody:false,
		paths:["$.n","$.s","$.x","$.b","$.missing","$.n.id"],read:async i=>row(i,i===1?'{"n":null,"s":"","x":0,"b":false}':'invalid')}));
	assert.match(xml, /r="K2"[^>]*><is><t[^>]*>null<\/t>.*r="L2"[^>]*><is><t[^>]*><\/t>.*>0<\/t>.*>false<\/t>/);
	assert.equal(xml.match(/>提取失败<\/t>/g)?.length,8);
	assert.match(xml,/响应不是有效 JSON/);
});

test("one field exports the value itself, preserving root type, arrays and falsey values", async () => {
	const body = {result:{a:"a"},a:"a",list:[1,2],zero:0,b:false,empty:"",nil:null};
	for (const [path,expected] of Object.entries({"$":body,"$.result":body.result,"$.a":"a","$.result.a":"a",
		"$.list":body.list,"$.zero":0,"$.b":false,"$.empty":"","$.nil":null,"$.absent":null})) {
		const out = await loopJson({...jsonOptions,mode:"fields",paths:loopExportPaths(path),
			read:async i=>row(i,JSON.stringify(body))});
		assert.deepEqual(JSON.parse(await out.blob.text()),[expected],path);
	}
});

test("Excel, single-value JSON and merged items accept equivalent array paths", async () => {
	const list = [{result:{list:[{a:"苹果"},{a:"香蕉"}]}}];
	const read = async (i:number)=>row(i,JSON.stringify(list));
	const paths = loopExportPaths("$.0.result.list.0.a\n$[0]result.list[0]a\n$[0].result.list[0].a\n$[0]result.list.0.a");
	for (const path of paths) {
		const out = await loopJson({...jsonOptions,mode:"fields",paths:[path],read});
		assert.deepEqual(JSON.parse(await out.blob.text()),["苹果"],path);
	}
	const xml = await sheet(await loopWorkbook({...options,paths,read,includeBody:false}));
	assert.equal(xml.match(/>苹果</g)?.length,4);
	const root = await loopJson({...jsonOptions,mode:"fields",paths:["$"],read});
	assert.deepEqual(JSON.parse(await root.blob.text()),[list]);
	const merged = await loopJson({...jsonOptions,paths:loopExportPaths("$[0]result.list"),itemPaths:["$.a"],read,count:2});
	assert.deepEqual(JSON.parse(await merged.blob.text()),["苹果","香蕉","苹果","香蕉"]);
	for (const path of ["$[0]..result", "$[abc]a", "$[0].", "$.0..a"]) assert.throws(()=>loopExportPaths(path),/无效/);
});

test("all export paths require an explicit root, including array selectors and item fields", async () => {
	for (const path of ["id","data.items","0.result","[0].result","$id","$$","$."]) {
		assert.throws(()=>loopExportPaths(path));
	}
	assert.throws(()=>loopExportPaths("$.id\nname"),/必须以/);
	await assert.rejects(loopWorkbook({...options,paths:["id"]}),/必须以/);
	await assert.rejects(loopJson({...jsonOptions,mode:"fields",paths:["0.result"]}),/必须以/);
	await assert.rejects(loopJson({...jsonOptions,paths:["data.items"]}),/必须以/);
	await assert.rejects(loopJson({...jsonOptions,itemPaths:["id"]}),/必须以/);
	const merged = await loopJson({...jsonOptions,paths:["$"],itemPaths:["$.id"],read:async i=>row(i,'[{"id":0},{"id":2}]')});
	assert.deepEqual(JSON.parse(await merged.blob.text()),[0,2]);
});

test("exports sparse iterations in execution order with consecutive Excel row addresses",async()=>{
 const {exportGaps}=await import("./LoopExport.ts");
 const snapshot={runId:"r",total:6,gaps:[{first:1,last:1},{first:5,last:8}]};
 const gaps=await exportGaps("r",6,snapshot,async()=>assert.fail(),options.signal);
 const source={...options,count:6,gaps,read:async(i:number)=>row(i,String(i))};
 const output=await loopJson({...source,mode:"body",pretty:false,skipFailed:false});
 assert.deepEqual(JSON.parse(await output.blob.text()),[2,3,4,9,10,11]);
 const xml=await sheet(await loopWorkbook(source));
 assert.match(xml,/<row r="2"><c r="A2"><v>2<\/v>/);
 assert.match(xml,/<row r="7"><c r="A7"><v>11<\/v>/);
 assert.match(xml,/autoFilter ref="A1:K7"/);
});

test("old services use ranked summaries and tolerate shifted rows while paging",async()=>{
 const {exportGaps}=await import("./LoopExport.ts");
 const rows=(...ids:number[])=>ids.map(id=>row(id));
 const snapshot={runId:"r",page:4,pageSize:1,total:4,rows:rows(6)};
 assert.deepEqual(await exportGaps("r",4,{...snapshot,rows:rows(4)},async()=>assert.fail(),options.signal),[]);
 const gaps=await exportGaps("r",4,snapshot,async page=>({...snapshot,page,pageSize:2,
  rows:page===1?rows(2,3):page===2?rows(3,5):rows(6)}),options.signal);
 assert.deepEqual(gaps,[{first:1,last:1},{first:4,last:4}]);
 await assert.rejects(exportGaps("x",4,snapshot,async()=>assert.fail(),options.signal),/刷新重试/);
});
