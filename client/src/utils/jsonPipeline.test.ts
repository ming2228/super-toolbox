import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {LuaFactory} from "wasmoon";
import {runLua} from "../components/jsonEditor/luaRuntime.ts";
import {quickScript} from "../components/jsonEditor/quickScript.ts";
import {runtimes} from "../components/jsonEditor/scriptRuntimes.ts";
import {loadProgram,wasiScript} from "../components/jsonEditor/wasiScript.ts";
import {runPipeline,type PipelineSpec} from "./jsonPipeline.ts";
import {documentExamples} from "./jsonExamples.ts";
import {processJson} from "./jsonPipelineCore.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));
const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
const defaults:PipelineSpec = {lang:"javascript",filter:"",sort:"",transform:"",desc:false};

async function run(input:string, options:Partial<PipelineSpec>, expectedCalls = 0) {
	const spec = {...defaults,...options};
	let calls = 0;
	const result = await processJson(new WebAssembly.Instance(wasm),new Blob([input]),spec,async (code,source) => {
		calls++;
		const {lang} = spec;
		if (lang === "lua") return runLua(new LuaFactory(),code,source,[]);
		if (lang === "javascript" || lang === "typescript") return quickScript(lang,code,source,[]);
		const runtime = runtimes[lang];
		const bytes = readFileSync(join(dir!,new URL(runtime.url).pathname.split("/").at(-1)!));
		assert.equal(createHash("sha256").update(bytes).digest("hex"),runtime.hash);
		return wasiScript(await loadProgram(lang),Uint8Array.from(bytes).buffer,code,source,[]);
	});
	assert.equal(calls,expectedCalls);
	return result.text();
}

test("preserves exact source members, stable ties, empty roots and escaped keys",async () => {
	const a = '{"x":1.000, "s":"\\u0061"}', b = '{"x":1e0}', c = '{"x":9007199254740993}';
	assert.equal(await run(`[ ${a}, ${c}, ${b} ]`,{sort:"return item.x;"}),`[${a},${b},${c}]`);
	assert.equal(await run('[1,2]',{filter:"return index >= length;"}),"[]");
	assert.equal(await run('{}',{sort:"return key;"}),"{}");
	const input = '{"水:" : 9007199254740993, "a\\u003A" : 1.000}';
	assert.equal(await run(input,{sort:"return key;",transform:"return [key,value];"},0),
		'{"a\\u003A" : ["a:",1],"水:" : ["水:",9007199254740993]}');
});

test("a sorted sparse range retains original indices and length across batches",async () => {
	const rows = Array.from({length:2050},(_,i) => i);
	const input = JSON.stringify([2050,"水".repeat(800000),...rows]);
	const output = await run(input,{filter:"return index !== 1;",sort:"return item;",desc:true,
		transform:"return [index,length,item];"},0);
	assert.deepEqual(JSON.parse(output),[[0,2052,2050],...rows.reverse().map(i => [i+2,2052,i])]);
});

test("rejects invalid JSON, invalid script output and cancellation",async () => {
	await assert.rejects(run('{"a":0,"a":1}',{}),/duplicate/);
	await assert.rejects(run("[1]",{transform:"return undefined;"}),/JSON/);
	await assert.rejects(run("[1]",{filter:"return String(item);"}),/布尔/);
	await assert.rejects(runPipeline(new Blob(),defaults,AbortSignal.abort()),{name:"AbortError"});
});

for (const lang of ["javascript","typescript"] as const) {
	test(lang+" sorts non-finite fallback keys last in both directions",async () => {
		const input='[{"x":"bad"},{"x":2},{"x":0},{"x":"Infinity"}]';
		const sort="return Number(item.x)";
		assert.equal(await run('[{"x":0},{"x":1}]',{lang,sort:"return decimal(item.x).div(item.x)"},1),'[{"x":1},{"x":0}]');
		assert.equal(await run(input,{lang,sort},1),'[{"x":0},{"x":2},{"x":"bad"},{"x":"Infinity"}]');
		assert.equal(await run(input,{lang,sort,desc:true},1),'[{"x":2},{"x":0},{"x":"bad"},{"x":"Infinity"}]');
	});

	test(lang+" accelerates escaped literals, computed keys and primitive Set operations",async () => {
		const input = '[{"name":"a\\"b","active":true,"tags":["z","z",false,0,1,"1"]},{"name":"x"}]';
		const filter = 'return typeof item.name === "string" && item.name.includes("a\\"b");';
		const transform = 'return [item[item.active ? "name" : "id"], [...new Set(item.tags)], new Set(item.tags).size]';
		assert.equal(await run(input,{lang,filter,transform}), '[["a\\"b",["z",false,0,1,"1"],5]]');
		const distinct = 'return Array.from(new Set(item.tags));';
		assert.equal(await run('[{"tags":[{"id":1},{"id":1}]}]',{lang,transform:distinct},1),'[[{"id":1},{"id":1}]]');
	});
}

const cases = {
	javascript:["return item[item.field];","return index + length;"],
	typescript:["return item[item.field];","const n:number = index; return n + length;"],
	lua:["return item[item.field]","return index + length"],
	python:['return item[item["field"]]','return index + length'],
	ruby:['return item[item["field"]]','return index + length'],
	php:["return $item->{$item->field};","return $index + $length;"]
};
for (const lang of Object.keys(cases) as PipelineSpec["lang"][]) {
	const [sort,transform] = cases[lang];
	const skip = lang in runtimes && !dir;
	test(lang+" preserves dynamic sort order and only replays uncompiled stages",{skip},async () => {
		const input = '[{"field":"p","p":3},{"field":"q","q":2}]';
		assert.equal(await run(input,{lang,sort,transform},lang==="javascript"?0:1),"[3,2]");
	});
}

test("mutating filters cannot change sort keys, skipped rows or original output",async () => {
	const input = '[{"n":2.000},{"n":1},{"skip":true}]';
	const filter = "item.n=0; return !item.skip;";
	const sort = "if (item.skip) throw Error('skipped'); return item.n;";
	assert.equal(await run(input,{filter,sort},2),'[{"n":1},{"n":2.000}]');
});

test("native indices use original row numbers and reject out-of-range spans",async () => {
	const source = new Blob(["[1,2,3]"]);
	const encode = (...values:number[]) => {
		const bytes = Buffer.alloc(values.length*4);
		values.forEach((value,i) => bytes.writeUInt32LE(value,i*4));
		return bytes.toString("base64");
	};
	const index = {spans:encode(1,1,2,3,3,4,5,5,6),ids:encode(2,0),object:false};
	const spec = {...defaults,transform:"return [index,length,item];"};
	const execute = (code:string,input:string) => quickScript("javascript",code,input,[]);
	const output = await processJson(index,source,spec,execute);
	assert.equal(await output.text(),"[[2,3,3],[0,3,1]]");
	await assert.rejects(processJson({...index,ids:encode(3)},source,spec,execute),/无效/);
	await assert.rejects(processJson({...index,spans:encode(1,1,2,3,3,4,5,5,8)},source,spec,execute),/不匹配/);
});

test("oversized projected values stay readable but cannot enter a transform",async () => {
	const input = '["'+"a".repeat(8<<20)+'"]';
	assert.equal(await run(input,{filter:"return index === 0;"}),input);
	await assert.rejects(run(input,{transform:"return item;"}),/8 MiB/);
});

for(const lang of Object.keys(cases) as PipelineSpec["lang"][]) {
	test(lang+" runs document-derived examples with real field names and escaped values",{skip:lang in runtimes && !dir},async()=>{
		const row={price:1.1,quantity:3,'a"b':"茶 \"$price #{2+2} \\",active:true,tags:[1],nested:{code:"xyz"},nil:null};
		const input=JSON.stringify([row]);
		const filters=documentExamples(input,lang,"filter");
		const sort=documentExamples(input,lang,"sort");
		const transforms=documentExamples(input,lang,"transform");
		const scripts=[...filters,...sort,...transforms];
		const expressions=scripts.map(e=>"("+e.code.slice(7).replace(/;$/,"")+")");
		const transform=lang==="lua"?"return array{"+expressions.join(",")+"}":"return ["+expressions.join(",")+"]"+(lang==="php"?";":"");
		const [results]=JSON.parse(await run(input,{lang,transform},1));
		assert.equal(results.length,scripts.length);
		assert(filters.every((_,i)=>typeof results[i]==="boolean"));
		assert.equal(results[scripts.findIndex(e=>e.title.startsWith('a"b 等于'))],true);
		assert.equal(results[scripts.findIndex(e=>e.title==="提取 nested.code")],"xyz");
		assert.equal(results[scripts.findIndex(e=>e.title==="计算 price × quantity")],3.3);
		assert.equal(results[scripts.findIndex(e=>e.title==="price 等于 1.1")],true);
		const total=transforms.find(e=>e.title==="计算 price × quantity")!.code;
		assert.equal(await run('[{"price":1},{"quantity":2}]',{lang,transform:total},lang==="javascript"||lang==="typescript"?1:0),'[null,null]');
		const obj='{"first":{"n":1},"next":{"n":2}}';
		const key=documentExamples(obj,lang,"filter")[0];
		assert.equal(key.variable,"key");
		assert.equal(await run(obj,{lang,transform:key.code},0),'{"first":true,"next":false}');
		assert.deepEqual(documentExamples(obj,lang,"sort").map(e=>e.variable),["key"]);
	});
}

const projections = {
	javascript:"return {renamed:item.a[0].b}",
	typescript:"return {renamed:item['a'][0].b};",
	php:"return ['renamed' => $item->a[0]->b];",
	ruby:"return {'renamed' => item['a'][0]['b']}",
	python:"return {'renamed': item['a'][0]['b']}",
	lua:"return {renamed = item.a[1].b}"
};
for(const lang of Object.keys(projections) as PipelineSpec["lang"][]) {
	test(lang+" static projection agrees with the original runtime",{skip:lang in runtimes && !dir},async()=>{
		const input='[{"a":[{"b":"茶🍵"}],"unused":123}]';
		const transform=projections[lang];
		const result=await run(input,{lang,transform});
		// Pad beyond the AST compilation budget to exercise the same script in the sandbox.
		const reference=await run(input,{lang,transform:transform.padEnd(4097)},1);
		assert.equal(result,reference);
		assert.equal(result,'[{"renamed":"茶🍵"}]');
	});
}

test("a missing projected property falls back without duplicating partial output",async()=>{
	const input='[{"p":1},{},{"p":2}]';
	assert.equal(await run(input,{transform:"return {price:item.p}"},1),'[{"price":1},{},{"price":2}]');
});

const guardedParse = "try {\n item.properties = JSON.parse(item.properties)\n} catch (error) {\n}\nreturn item";
for (const lang of ["javascript","typescript"] as const) {
	test(lang+" guarded JSON.parse retains invalid strings and exact numbers",async()=>{
		const input=JSON.stringify(['[{"name":"茶🍵","price":12345678901234567890}]',"{","",null,"false","null",true,"123",undefined]
			.map((properties,id)=>({id,properties})));
		const result=await run(input,{lang,transform:guardedParse});
		assert.equal(result,await run(input,{lang,transform:guardedParse.padEnd(4100)},1));
		assert(result.includes('"price":12345678901234567890'));
	});
}

test("only unsupported guarded rows enter the sandbox, in sorted order",async()=>{
	const input=JSON.stringify([["1"],"true",["2"],["3"],"{}",["4"]].map((properties,id)=>({id,properties})));
	const spec={...defaults,sort:"return item.id",desc:true,transform:guardedParse};
	const ids:number[]=[];
	const result=await processJson(new WebAssembly.Instance(wasm),new Blob([input]),spec,async(code,data)=>{
		ids.push(...JSON.parse(data).map(([id]:[number])=>id));
		return quickScript("javascript",code,data,[]);
	});
	assert.deepEqual(ids,[5,3,2,0]);
	assert.equal(await result.text(),await run(input,{...spec,transform:guardedParse.padEnd(4100)},1));
});

test("static scan finishes in one pass and preserves length-dependent conditions",async()=>{
	const rows=Array.from({length:4000},(_,id)=>({id,quantity:id%3,amount:id%11,properties:"[1]"}));
	let passes=0;
	class Source extends Blob {
		override stream(){ passes++; return super.stream(); }
	}
	const source=new Source([JSON.stringify(rows)]);
	const invoke=(filter:string)=>processJson(new WebAssembly.Instance(wasm),source,
		{...defaults,filter,sort:"return item.amount",transform:guardedParse},async()=>{throw Error("unexpected sandbox")});
	const sorted=rows.filter(r=>r.quantity===1).sort((a,b)=>a.amount-b.amount);
	assert.deepEqual(JSON.parse(await (await invoke("return item.quantity === 1")).text()),sorted.map(r=>({...r,properties:[1]})));
	assert.equal(passes,1);
	assert.equal(JSON.parse(await (await invoke("return index >= length - 1")).text())[0].id,3999);
});

const jsFields={
	omit:"item.a = undefined; return item",
	clear:"item.a = null; return item",
	copy:"item.a = item.aa; return item"
};
const fieldScripts={
	javascript:jsFields,
	typescript:jsFields,
	lua:{omit:"item.a = nil; return item",clear:"item.a = null; return item",copy:"item.a = item.aa; return item"},
	python:{omit:"item.pop('a', None)\nreturn item",clear:"item['a'] = None\nreturn item",copy:"item['a'] = item.get('aa')\nreturn item"},
	ruby:{omit:"item.delete('a'); return item",clear:"item['a'] = nil; return item",copy:"item['a'] = item['aa']; return item"},
	php:{omit:"unset($item->a); return $item;",clear:"$item->a = null; return $item;",copy:"$item->a = $item->aa; return $item;"}
};

async function compareFieldResult(lang:PipelineSpec["lang"],input:string,transform:string,expected:unknown) {
	// The padded program takes the sandbox path. The short version must run without any sandbox calls.
	const reference=await run(input,{lang,transform:transform.padEnd(4097)},1);
	assert.deepEqual(JSON.parse(reference),expected);
	assert.deepEqual(JSON.parse(await run(input,{lang,transform})),expected);
}

for(const lang of Object.keys(fieldScripts) as PipelineSpec["lang"][]) {
	const {omit,clear,copy}=fieldScripts[lang];
	test(lang+" distinguishes omitted keys, null and missing sources per row",{skip:lang in runtimes && !dir},async()=>{
		const input='[{"a":1,"keep":null},{"keep":false,"a":null},{"a":2},{},{"aa":null,"a":1},{"aa":0},{"aa":false},{"aa":""}]';
		const retained=[{keep:null},{keep:false},{},{},{aa:null},{aa:0},{aa:false},{aa:""}];
		const cleared=retained.map(row=>({...row,a:null}));
		await compareFieldResult(lang,input,omit,retained);
		await compareFieldResult(lang,input,clear,cleared);
		const missing=(lang==="javascript" || lang==="typescript" || lang==="lua") ? retained : cleared;
		await compareFieldResult(lang,input,copy,[
			...missing.slice(0,4),{aa:null,a:null},{aa:0,a:0},{aa:false,a:false},{aa:"",a:""}
		]);
	});
}

for(const lang of ["javascript","typescript"] as const) {
	test(lang+" omits undefined object fields and retains null array positions",async()=>{
		await compareFieldResult(lang,'[{"a":1,"b":null}]',"delete item.a; return item",[{b:null}]);
		await compareFieldResult(lang,"[{}]","return {a:undefined, b:null, c:undefined, d:[undefined,null], e:undefined}",[{b:null,d:[null,null]}]);
	});
	test(lang+" preserves own-property checks before serialization",async()=>{
		for(const [statement,present] of [["item.a = undefined",true],["delete item.a",false]] as const) {
			const transform=statement+'; return [Object.hasOwn(item, "a"), item]';
			assert.deepEqual(JSON.parse(await run('[{"a":1},{}]',{lang,transform},1)),[[present,{}],[present,{}]]);
		}
	});
}

test("Python direct missing-key lookup still raises KeyError",{skip:!dir},async()=>{
	await assert.rejects(run('[{"a":1}]',{lang:"python",transform:"item['a'] = item['aa']\nreturn item"},1),/KeyError/);
});

test("defaults and guarded reads distinguish missing from explicit null", async()=>{
	const input='[{"a":1},{"src":null},{"src":0},{"src":false},{"src":""},{"src":"null"},{"src":"bad","a":2}]';
	for(const transform of ["item.a=item.src ?? null; return item","item.a=item.src || null; return item",
		"try {item.a=JSON.parse(item.src)}catch(e){} return item","item.a=undefined; item.b=null; return item"]) {
		const expected=await run(input,{transform:transform.padEnd(4097)},1);
		assert.deepEqual(JSON.parse(await run(input,{transform})),JSON.parse(expected));
	}
	await compareFieldResult("javascript",'{"one":{"a":1,"b":null},"two":{}}',"value.a=undefined;return value",{one:{b:null},two:{}});
	await compareFieldResult("lua",'[{}]',"return {a=nil,b=null}",[{b:null}]);
});

for (const lang of ["javascript","typescript","python","ruby","php","lua"]) {
	test(lang+" guarded parse matches the runtime for mixed rows", {skip:!dir && ["ruby","php","python"].includes(lang)}, async () => {
		const samples = await import(new URL("../../json-catch-cases.mjs",import.meta.url).href);
		const input = JSON.stringify(['[{"name":"茶","price":123}]',"!","not json","{broken","", "null",null,undefined,"false","0"].map((properties,i)=>({properties,quantity:1,amount:i,price:10})));
		for (const spec of samples.cases as (PipelineSpec & {name:string})[]) {
			if (spec.lang!==lang) continue;
			const fast = await run(input,spec);
			const reference = await run(input,{...spec,transform:spec.transform.padEnd(4097)},1);
			assert.deepEqual(JSON.parse(fast),JSON.parse(reference),spec.name);
		}
	});
}

test("streaming sorted transforms reuse their gather window and preserve separators", async () => {
	const payload="x".repeat(64*1024);
	const rows=Array.from({length:390},(_,i)=>JSON.stringify({i,payload}));
	const source = new Blob(["[",rows.join(","),"]"]);
	const chunks:Blob[]=[];
	const result = await processJson(new WebAssembly.Instance(wasm),source,{
		...defaults,sort:"return item.i",desc:true,transform:"return item.i"
	},async()=>assert.fail("unexpected sandbox"),undefined,async part=>{chunks.push(part);});
	assert.equal(result.size,0);
	assert.ok(chunks.length>=3);
	assert.deepEqual(JSON.parse(await new Blob(chunks).text()),rows.map((_,i)=>i).reverse());
});

test("streaming output closes empty roots and propagates write errors",async()=>{
	for(const input of ["[]","{}","[1,2]","{\"a\":1}"]) {
		const source=new Blob([input]);
		const parts:Blob[]=[];
		const invoke=(sink:(part:Blob)=>Promise<void>)=>processJson(new WebAssembly.Instance(wasm),source,defaults,async()=>assert.fail(),undefined,sink);
		await invoke(async part=>{parts.push(part);});
		assert.equal(await new Blob(parts).text(),input);
		await assert.rejects(invoke(async()=>{throw Error("storage failed");}),/storage failed/);
	}
});

test("missing projection fields replay only affected records with original indices",async()=>{
	const spec={...defaults,transform:"return {a:item.a,i:index}"};
	const stats:Partial<import("./jsonPipeline.ts").PipelineStats>={};
	const after=await processJson(new WebAssembly.Instance(wasm),new Blob(['[{"a":1},{},{},{"a":4}]']),spec,async(code,input)=>{
		assert.deepEqual(JSON.parse(input).map((x:unknown[])=>x[0]),[1,2]);
		return quickScript("javascript",code,input,[]);
	},undefined,undefined,stats);
	assert.deepEqual(JSON.parse(await after.text()),[{a:1,i:0},{i:1},{i:2},{a:4,i:3}]);
	const {total,selected,replayed,replayKept,transformReplay}=stats;
	assert.deepEqual({total,selected,replayed,replayKept,transformReplay},{total:4,selected:4,replayed:0,replayKept:0,transformReplay:2});
	assert.ok(stats.selectionMs!>=0 && stats.projectionMs!>=0);
});

for(const lang of ["javascript","typescript"] as const) {
	test(lang+" caught JSON.parse in a multi-field transform keeps preceding writes and continues",async()=>{
		const source=JSON.stringify(['[{"a":1}]',"bad","",undefined,"false","null","1."].map(properties=>
			({properties,unit_price:125,price:1000,amount:500})));
		for(const [prefix,arg] of [["","properties"],["","item.properties"],["const properties=item.properties;","properties"]]) {
			const transform=prefix+`item.propertiesCopy = null
try {
  item.propertiesCopy = JSON.parse(${arg});
} catch (error) {}
item.unit_price /= 100
item.price /= 100
item.amount /= 100
return item`;
			const spec={...defaults,lang,transform};
			const stats={};
			const result=await processJson(new WebAssembly.Instance(wasm),new Blob([source]),spec,
				async(code,input)=>quickScript(lang,code,input,[]),undefined,undefined,stats);
			const {pipelineScript}=await import("./jsonPipelineScript.ts");
			const rows=JSON.parse(source).map((v:unknown,i:number)=>[i,null,v]);
			const expected=await quickScript(lang,pipelineScript(spec,false,rows.length,true),JSON.stringify(rows),[]);
			assert.deepEqual(JSON.parse(await result.text()),JSON.parse(expected));
			assert.equal((stats as {transformReplay?:number}).transformReplay,0,transform);
		}
	});
}

test("late and frequent selection holes keep one scan, bounded batches and source order",async()=>{
	for(const missing of [0,1,10,100,1000,5000]) {
		let passes=0,seen=0;
		class Source extends Blob {
			override stream(){ passes++; return super.stream(); }
		}
		const rows=Array.from({length:10000},(_,i)=>i>=10000-missing ? {id:i} : {id:i,ok:i%2===0});
		const source=new Source([JSON.stringify(rows)]);
		const stats:Partial<import("./jsonPipeline.ts").PipelineStats>={};
		const after=await processJson(new WebAssembly.Instance(wasm),source,{...defaults,filter:"return item.ok"},async(_,input)=>{
			const batch=JSON.parse(input) as [number,null,{id:number}][];
			assert.ok(batch.length>0 && batch.length<=1024);
			return JSON.stringify(batch.map(([i,k,value])=>{
				assert.equal(i,10000-missing+seen++);
				assert.equal(k,null);
				assert.equal(i,value.id);
				return [i%2===0,null];
			}));
		},undefined,undefined,stats);
		assert.equal(passes,1);
		assert.equal(stats.fused,true);
		assert.equal(seen,missing);
		assert.equal(stats.replayed,missing);
		assert.equal(await after.text(),JSON.stringify(rows.filter(r=>r.id%2===0)));
	}
});

test("row scripts cannot read the transport batch as data",async()=>{
	const {sampleScript}=await import("./jsonSampleScript.ts");
	const {pipelineScript}=await import("./jsonPipelineScript.ts");
	for(const lang of ["javascript","typescript","lua"] as const) {
		const spec={...defaults,lang,transform:lang==="lua" ? "return data == nil" : "return typeof data === 'undefined'"};
		const invoke=(code:string)=>lang==="lua" ? runLua(new LuaFactory(),code,"[[0,null,1]]",[]) :
			quickScript(lang,code,"[[0,null,1]]",[]);
		assert.deepEqual(JSON.parse(await invoke(pipelineScript(spec,false,1,true))),[true]);
		assert.deepEqual(JSON.parse(await invoke(sampleScript(spec,"transform",false,1,1,1))),[[true,true]]);
	}
});

test("windowed WASM selection handles wide blocks and memory growth across windows",async()=>{
	const rows=Array.from({length:133000},(_,i)=>({n:i,s:i===999?"水".repeat(400000):"x"}));
	const input=JSON.stringify(rows);
	const output=await run(input,{sort:"return item.n",desc:true,transform:"return [index, item.n]"});
	assert.deepEqual(JSON.parse(output),rows.reverse().map(({n})=>[n,n]));
	const spaced=JSON.stringify(rows.slice(0,2000),null,2);
	assert.deepEqual(JSON.parse(await run(spaced,{filter:"return index % 3 === 0"})),rows.slice(0,2000).filter((_,i)=>i%3===0));
});

test("growing the WASM projection input preserves every original index",async()=>{
	const input=JSON.stringify(Array(100).fill("z".repeat(1000)));
	assert.deepEqual(JSON.parse(await run(input,{transform:"return index"})),Array.from({length:100},(_,i)=>i));
});

for(const lang of ["javascript","typescript"] as const) {
	test(lang+" computes tiny numeric keys with the runtime exponent spelling",async()=>{
		const input='[{"k":0.0000001,"price0.0000001":1,"price1e-7":2}]';
		for(const transform of ['return item["price"+item.k]','return item[`price${item.k}`]']) {
			assert.equal(await run(input,{lang,transform},1),"[2]");
		}
	});
}

test("single pass projects validated rows without a second Blob read",async()=>{
	class OnePass extends Blob {
		override slice():Blob {throw Error("unexpected gather");}
	}
	const items=Array.from({length:8000},(_,i)=>({n:i%4,name:"茶🍵",extra:[i]}));
	for(const filter of ["","return item.n > 1","return index < 0"]) {
		const stats:Partial<import("./jsonPipeline.ts").PipelineStats>={};
		const source=new OnePass([JSON.stringify(items)]);
		const output=await processJson(new WebAssembly.Instance(wasm),source,
			{...defaults,filter,transform:"return item.n"},async()=>assert.fail(),undefined,undefined,stats);
		assert.equal(stats.direct,true);
		assert.deepEqual(JSON.parse(await output.text()),items.map(v=>v.n).filter(n=>!filter || (filter.includes("item.n") && n>1)));
	}
});

test("a late projection hole rewinds staged output and preserves only original rows",async()=>{
	const text="m".repeat(1800);
	const input=JSON.stringify([...Array(800).fill({text}),{}]);
	const written:Blob[]=[];
	let resets=0;
	const sink=Object.assign(async (part:Blob)=>{written.push(part);},{reset:async()=>{
		assert.ok(written.length>0);
		written.length=0;
		resets++;
	}});
	const stats:Partial<import("./jsonPipeline.ts").PipelineStats>={};
	await processJson(new WebAssembly.Instance(wasm),new Blob([input]),{...defaults,transform:"return item.text"},
		async(_,rows)=>{
			assert.deepEqual(JSON.parse(rows),[[800,null,{}]]);
			return '["recovered"]';
		},undefined,sink,stats);
	assert.equal(resets,1);
	assert.equal(stats.transformReplay,1);
	assert.deepEqual(JSON.parse(await new Blob(written).text()),[...Array(800).fill(text),"recovered"]);
});

test("malformed suffix never publishes to a normal sink, length and object keys still work",async()=>{
	const input=JSON.stringify(Array(18000).fill({n:12}));
	let writes=0;
	await assert.rejects(processJson(new WebAssembly.Instance(wasm),new Blob([input,"!"]),
		{...defaults,transform:"return item.n"},async()=>assert.fail(),undefined,async()=>{writes++}));
	assert.equal(writes,0);
	assert.equal(await run(input,{filter:"return index===0",transform:"return length"}),"[18000]");
	const object='{"a\\u0062":"'+ "x".repeat(140000)+'"}';
	assert.equal(await run(object,{transform:"return key"}),'{"a\\u0062":"ab"}');
});

test("sorted output scatters complete runs once, including long rows and partial writes",async()=>{
	const rows=Array.from({length:5200},(_,i)=>JSON.stringify({id:i,k:i%7,s:"水".repeat(i===123 ? 190000 : 270)}));
	const input=new Blob(["[",rows.join(", "),"]"]);
	const expected=new Blob(["[",rows.map((_,i)=>i).sort((a,b)=>b%7-a%7).map(i=>rows[i]).join(","),"]"]);
	const spec={...defaults,sort:"return item.k",desc:true};
	const run=(sink?:Parameters<typeof processJson>[5])=>processJson(new WebAssembly.Instance(wasm),input,spec,async()=>assert.fail(),undefined,sink);
	const bytes=new Uint8Array(expected.size);
	let written=0,read=0;
	const slice=input.slice.bind(input);
	input.slice=(a,b)=>{const part=slice(a,b);read+=part.size;return part;};
	const sink=Object.assign(async()=>assert.fail("unexpected sequential write"),{
		writeAt:async(at:number,chunk:Uint8Array)=>{
			await Promise.resolve();
			bytes.set(chunk,at);
			written+=chunk.length;
		}
	});
	await run(sink);
	assert.equal(written,expected.size);
	assert.ok(read>0 && read<=input.size);
	assert.deepEqual(bytes,new Uint8Array(await expected.arrayBuffer()));
	assert.equal(await (await run()).text(),await expected.text());
	await assert.rejects(run(Object.assign(async()=>assert.fail(),{writeAt(){throw Error("quota");}})),/quota/);
});

test("high-cardinality reverse order falls back before the first positioned write",async()=>{
	const rows=Array.from({length:5000},(_,i)=>JSON.stringify({id:i,text:"x".repeat(850)}));
	const chunks:Blob[]=[];
	const sink=Object.assign(async(b:Blob)=>{chunks.push(b);},{writeAt(){assert.fail();}});
	await processJson(new WebAssembly.Instance(wasm),new Blob(["["+rows.join(",")+"]"]),
		{...defaults,sort:"return item.id",desc:true},async()=>assert.fail(),undefined,sink);
	assert.equal(await new Blob(chunks).text(),"["+rows.reverse().join(",")+"]");
});

test("sorted output publishes the same boundaries and formatted lines as an independent scan",async()=>{
	const {indexJson}=await import("./jsonPages.ts");
	const {bucketSizes}=await import("./jsonSortedOutput.ts");
	const caps=bucketSizes([0,3000,8000,900000],90_000_000);
	assert.ok(caps.reduce((a,b)=>a+b)<=4<<20);
	assert.ok(caps[3]>caps[2] && caps[0]<=3000);
	for(const mode of ["uniform","pair","many","wide","random","reverse"]) {
		const count=9500;
		const list=Array.from({length:count},(_,i)=>{
			const k=mode==="reverse"?i:mode==="random"?(i*4099)%count:i%301;
			const a=mode==="wide" && i===8851 ? Array(320).fill(1) :
				mode==="many" ? Array(i%8).fill({v:[]}) : mode==="pair" && i%2 ? [1] : [];
			return {k,i,a,text:'水"\\,'.repeat(100)};
		});
		const input=new Blob([JSON.stringify(list)]);
		let pages:import("./jsonPages.ts").PageIndex|undefined;
		const full=await processJson(new WebAssembly.Instance(wasm),input,
			{...defaults,sort:"return item.k",desc:true,filter:"return index % 13 !== 0"},
			async()=>assert.fail(),undefined,undefined,{},true,index=>{pages=index;});
		const expected=list.filter(v=>v.i%13).sort((a,b)=>b.k-a.k);
		assert.equal(await full.text(),JSON.stringify(expected),mode);
		assert.deepEqual(pages,await indexJson(full,()=>{}),mode);
	}
});

test("sorted objects preserve escaped keys and oversized members keep raw indexing",async()=>{
	const {indexJson}=await import("./jsonPages.ts");
	for(const text of ['{"z":[{},3],"a\\u003a": {"b":true},"x":null}',JSON.stringify({"a":"x".repeat(1048576),"b":1})]) {
		let pages:import("./jsonPages.ts").PageIndex|undefined;
		const blob=await processJson(new WebAssembly.Instance(wasm),new Blob([text]),
			{...defaults,sort:"return key"},async()=>assert.fail(),undefined,undefined,{},true,index=>{pages=index;});
		if(blob.size>1048576) assert.equal(pages,undefined);
		else assert.deepEqual(pages,await indexJson(blob,()=>{}));
	}
});

test("sequential byte sink handles high-cardinality sort without writing a Blob per window",async()=>{
	const list=Array.from({length:12000},(_,i)=>({i,k:(i*5903)%12000,text:"x".repeat(380)}));
	const parts:Blob[]=[];
	let raw=0;
	const sink=Object.assign(async(part:Blob)=>{parts.push(part);},{
		writeAt(){assert.fail("unexpected scatter");},
		appendBytes(data:Uint8Array<ArrayBuffer>){parts.push(new Blob([data]));raw++;}
	});
	await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(list)]),
		{...defaults,sort:"return item.k"},async()=>assert.fail(),undefined,sink);
	assert.ok(raw>0);
	assert.equal(await new Blob(parts).text(),JSON.stringify(list.sort((a,b)=>a.k-b.k)));
});

test("native line measurement starts after the separator at an exact 65536-row window boundary",async()=>{
	const {indexJson}=await import("./jsonPages.ts");
	const ids=new Uint32Array(65537),spans=new Uint32Array(ids.length*3);
	const parts:string[]=[];
	let pos=1;
	for(let i=0;i<ids.length;i++) {
		const raw=i%32768===0?"10":"0";
		ids[i]=i;
		spans.set([pos,pos,pos+raw.length],3*i);
		pos+=raw.length+1;
		parts.push(raw);
	}
	const input=new Blob(["[",parts.join(","),"]"]);
	const native={object:false,ids:Buffer.from(ids.buffer).toString("base64"),spans:Buffer.from(spans.buffer).toString("base64")};
	let pages:import("./jsonPages.ts").PageIndex|undefined;
	const output=await processJson(native,input,{...defaults,sort:"return index"},async()=>assert.fail(),
		new WebAssembly.Instance(wasm),undefined,{},true,index=>{pages=index;});
	assert.equal(await output.text(),await input.text());
	assert.deepEqual(pages,await indexJson(output,()=>{}));
});

test("sorted write buckets reuse slack without exceeding the pool or single bucket limits",async()=>{
	const {bucketSizes}=await import("./jsonSortedOutput.ts");
	for(const sizes of [[5000000,10000000,400000,102400,4000000],
		Array.from({length:2048},(_,i)=>i%3 ? i+1 : 1000000)]) {
		let total=0;
		const offsets=sizes.map(size=>{const at=total;total+=size;return at;});
		const caps=bucketSizes(offsets,total);
		assert.ok(caps.every((cap,i)=>cap>0 && cap<=Math.min(sizes[i],2<<20)));
		assert.ok(caps.reduce((a,b)=>a+b,0)<=4<<20);
		const writes=caps.reduce((acc,cap,i)=>acc+Math.ceil(sizes[i]/cap),0);
		// The original continuous allocation needed 19 writes for five runs.
		if(sizes.length===5) assert.ok(writes<=17);
	}
});
