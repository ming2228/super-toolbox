import {test} from "node:test";
import assert from "node:assert/strict";
import {quickScript} from "../components/jsonEditor/quickScript.ts";
import {sampleRows} from "./jsonSampleCore.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";

const base:PipelineSpec={lang:"javascript",filter:"",sort:"",transform:"",desc:false};
const execute=(code:string,text:string)=>quickScript("javascript",code,text,[]);
const numbers=Array.from({length:12000},(_,i)=>i);
test("preview rejects duplicate keys by decoded name, including equal values across page splits",async()=>{
	const spec={...base,transform:"return item.a"};
	for(const doc of ['[{"a":1,"a":2}]','[{"a":[{"b":1,"\\u0062":1}]}]','{"x":{"a":1},"\\u0078":{"a":2}}']) {
		const pages=[doc.slice(0,-5),doc.slice(-5)];
		await assert.rejects(sampleRows({parts:2,structured:false,object:false},spec,async i=>pages[i],execute),/重复字段名/);
	}
	const doc=JSON.stringify([{a:[{x:1},{x:2}],x:'"}{"x":'}]);
	const result=await sampleRows({parts:1,structured:false,object:false},spec,async()=>doc,execute);
	assert.equal(await result.after.text(),'[[{"x":1},{"x":2}]]');
	const ahead='['+'0,'.repeat(101)+'{"a":1,"a":2}]';
	const limited=await sampleRows({parts:1,structured:false,object:false},{...base,filter:"return index>0"},async()=>ahead,execute);
	assert.equal(limited.scanned,101);
	assert.equal(limited.count,100);
});

async function sample(patch:Partial<PipelineSpec>,lastPage:number) {
	const reads:number[]=[];
	const result=await sampleRows({parts:12,counts:Array(12).fill(1000),structured:true,object:false},{...base,...patch},async i=>{
		reads.push(i);
		assert(i<=lastPage);
		return numbers.slice(i*1000,i*1000+1000).join(",");
	},execute);
	return {...result,reads,values:JSON.parse(await result.after.text())};
}

test("stop at the 100th filter hit and only sort and transform those records",async()=>{
	const r=await sample({filter:"return index%2===0",sort:"return -item",transform:"return [item,index,length]"},0);
	assert.equal(r.scanned,199);
	assert.deepEqual(r.values,numbers.slice(0,100).map(n=>[198-2*n,198-2*n,12000]));
});
test("filter scan never reads the 10001st record; tail shortcut uses real indices",async()=>{
	const r=await sample({filter:"return item>=10000"},9);
	assert.equal(r.scanned,10000);
	assert.equal(r.matched,0);
	assert.equal(r.limited,true);
	const tail=await sample({filter:"return index >= length - 10"},11);
	assert.deepEqual(tail.reads,[11]);
	assert.deepEqual(tail.values,numbers.slice(-10));
});
test("sort considers first 100 only, drops exceptions, puts invalid keys last",async()=>{
	const r=await sample({sort:"if(index===1)throw Error();return index===2?null:item",desc:true},0);
	assert.equal(r.scanned,100);
	assert.equal(r.errors,1);
	assert.equal(r.count,99);
	assert.equal(r.values[0],99);
	assert.equal(r.values.at(-1),2);
});
test("transform reads through failures until 100 successes or 10001 exceptions",async()=>{
	const r=await sample({transform:"if(index%2)throw Error();return item"},0);
	assert.equal(r.count,100);
	assert.equal(r.errors,99);
	assert.equal(r.scanned,199);
	const fail=await sample({transform:"if(index>0)throw Error();return item"},10);
	assert.equal(fail.errors,10001);
	assert.equal(fail.scanned,10002);
	assert.deepEqual(fail.values,[0]);
});
test("inline and split objects keep escaped keys, raw number literals and per-stage exceptions",async()=>{
	const doc=String.raw`{"a\"":9007199254740993,"b":[1,2],"c":"x,y"}`;
	const r=await sampleRows({parts:3,structured:false,object:false},{...base,filter:'if(key==="b") throw Error();return true',sort:"return key",desc:true},
		async i=>[doc.slice(0,4),doc.slice(4,15),doc.slice(15)][i],execute);
	assert.equal(r.errors,1);
	assert.equal(await r.after.text(),String.raw`{"c":"x,y","a\"":9007199254740993}`);
	const small=await sampleRows({parts:1,structured:false,object:false},{...base,transform:"return length-index"},async()=>"[1,2,3]",execute);
	assert.equal(await small.after.text(),"[3,2,1]");
});

test("dense tail page seeks to the real original indices before collecting the sample",async()=>{
	const r=await sampleRows({parts:1,structured:true,object:false,counts:[12000]},
		{...base,filter:"return index >= length - 10",transform:"return index"},async()=>numbers.join(","),execute);
	assert.equal(r.scanned,10);
	assert.deepEqual(JSON.parse(await r.after.text()),numbers.slice(-10));
});

for (const lang of ["javascript","typescript"] as const) {
	test(lang+" inline preview exposes the actual length through arguments",async()=>{
		const spec={...base,lang,transform:"return arguments[2]"};
		const result=await sampleRows({parts:1,structured:false,object:false},spec,async()=>"[2,3,1]",
			(code,text)=>quickScript(lang,code,text,[]));
		assert.equal(await result.after.text(),"[3,3,3]");
		await assert.rejects(sampleRows({parts:2,structured:false,object:false},spec,async()=>"[2,",execute),/计数索引/);
	});
}

test("preview compares cached UTF-8 keys stably within the first 100 candidates",async()=>{
	const keys=["😀","\uE000","A","😀",null];
	const input=Array.from({length:101},(_,i)=>({id:i,key:i===100?"":keys[i%5]}));
	const result=await sampleRows({parts:1,counts:[101],structured:true,object:false},
		{...base,sort:"return item.key"},async()=>JSON.stringify(input).slice(1,-1),execute);
	const expected=input.slice(0,100).sort((a,b)=>a.key===null?Number(b.key!==null):b.key===null?-1:Buffer.compare(Buffer.from(a.key),Buffer.from(b.key)));
	assert.deepEqual(JSON.parse(await result.after.text()),expected);
});
