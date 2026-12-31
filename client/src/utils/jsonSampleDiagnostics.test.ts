import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {sampleDiagnostics} from "./jsonSampleDiagnostics.ts";
import {sampleRows} from "./jsonSampleCore.ts";
import {quickScript} from "../components/jsonEditor/quickScript.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";

const wasm=new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));
const load=async()=>new WebAssembly.Instance(wasm);
const execute=(code:string,input:string)=>quickScript("javascript",code,input,[]);
const base:PipelineSpec={lang:"javascript",filter:"",sort:"",transform:"",desc:false};

test("only measure attempted rows, not unused batch members, with original index and length",async()=>{
	const spec={...base,filter:"return index % 2 === 0",sort:"return -index",transform:"return length - index"};
	const probe=sampleDiagnostics(spec,load);
	const result=await sampleRows({parts:2,object:false,structured:true,counts:[1000,1000]},spec,async page=>{
		assert.equal(page,0);
		return Array(1000).fill("0").join(",");
	},execute,probe.observe);
	assert.equal(result.count,100);
	assert.deepEqual(probe.result()?.map(r=>[r.total,r.replay,r.unsupported]),[[199,0,0],[100,0,0],[100,0,0]]);
});

test("WASM failure never drops a valid preview or reports zero replays",async()=>{
	const spec={...base,transform:"return item"};
	const probe=sampleDiagnostics(spec,async()=>{throw Error("offline")});
	const result=await sampleRows({parts:1,object:true,structured:false},{...spec,transform:"return value"},async()=>'{"x":2}',execute,probe.observe);
	assert.equal(await result.after.text(),'{"x":2}');
	assert.equal(probe.result(),undefined);
});

test("distinguish unsupported script from per-row fallback",async()=>{
	const spec={...base,transform:"for(let i=0;i<1;i++) item.n++; return item"};
	const probe=sampleDiagnostics(spec,load);
	await probe.observe("transform",['[0,null,{"n":1}]'],false,1);
	assert.equal(probe.result()?.[0].unsupported,1);
	assert.equal(probe.result()?.[0].replay,0);
});

test("bad filter result is an execution error, not a language replay",async()=>{
	const probe=sampleDiagnostics({...base,filter:"return 3"},load);
	await probe.observe("filter",["[0,null,1]"],false,1);
	assert.equal(probe.result()?.[0].error,1);
	assert.equal(probe.result()?.[0].replay,0);
});

test("guarded array coercion replays at the parse line without claiming a syntax error", async()=>{
	const spec={...base,transform:"try { item.a = JSON.parse(item.a) }catch(e){}\nreturn item"};
	const probe=sampleDiagnostics(spec,load);
	await probe.observe("transform",['[0,null,{"a":["1"]}]'],false,1);
	const reason=probe.result()![0].reasons[0];
	assert.equal(reason.kind,"replay");
	assert.equal(reason.line,1);
	assert.match(reason.reason,/类型转换/);
});
