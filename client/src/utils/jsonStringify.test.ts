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
import type {PipelineSpec} from "./jsonPipeline.ts";
import {processJson} from "./jsonPipelineCore.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

const dir=process.env.SUPER_TOOLBOX_WASI_DIR;
const wasm=new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));

async function execute(lang:PipelineSpec["lang"],code:string,source:string) {
	if(lang==="lua") return runLua(new LuaFactory(),code,source,[]);
	if(lang==="javascript" || lang==="typescript") return quickScript(lang,code,source,[]);
	const runtime=runtimes[lang];
	const file=new URL(runtime.url).pathname.split("/").at(-1)!;
	const bytes=readFileSync(join(dir!,file));
	assert.equal(createHash("sha256").update(bytes).digest("hex"),runtime.hash);
	return wasiScript(await loadProgram(lang),Uint8Array.from(bytes).buffer,code,source,[]);
}

// Execute the actual transform directly in its language engine, independently
// of WASM script recognition. Pass original indices in expected output order.
async function reference(spec:PipelineSpec,rows:unknown[],ids=rows.map((_,i)=>i)) {
	const code=pipelineScript(spec,false,rows.length,true);
	const source=JSON.stringify(ids.map(i=>[i,null,rows[i]]));
	return JSON.parse(await execute(spec.lang,code,source));
}

async function pipeline(spec:PipelineSpec,rows:unknown[],fallbackIds:number[]=[]) {
	const ids:number[]=[];
	const source=new Blob([JSON.stringify(rows)]);
	const result=await processJson(new WebAssembly.Instance(wasm),source,spec,(code,input)=>{
		for(const [id] of JSON.parse(input)) ids.push(id);
		return execute(spec.lang,code,input);
	});
	assert.deepEqual(ids,fallbackIds,spec.transform);
	return JSON.parse(await result.text());
}

const order='[{"name":"大 杯","id":"0007","qty":1,"extra":[true,false,null,{}]}]';
const rows=[
	{quantity:1,amount:3,properties:order},
	{quantity:1,amount:5,properties:'{"a": "a"}',propertiesCopy:"old"},
	{quantity:2,amount:9,properties:"skipped"},
	{quantity:1,amount:4,properties:' \n { "name" : "茶 🍵", "nested" : [ 1 , 2 ] } '},
	{quantity:1,amount:3,properties:order,propertiesCopy:null}
];

for(const lang of ["javascript","typescript","python","ruby","php","lua"] as const) {
	test(lang+" directly serializes an existing field, including null and quoted strings",
		{skip:lang in runtimes && !dir},async()=>{
			const transform={
				javascript:"item.copy = JSON.stringify(item.properties); return item",
				typescript:"item.copy = JSON.stringify(item.properties); return item",
				python:"item['copy'] = json.dumps(item['properties'])\nreturn item",
				ruby:"item['copy'] = JSON.generate(item['properties'])\nreturn item",
				php:"$item->copy = json_encode_exact($item->properties); return $item;",
				lua:"item.copy = stringifyJson(item.properties)\nreturn item"
			}[lang];
			const spec={lang,transform,sort:"",filter:"",desc:false};
			const input=[{properties:JSON.parse(order)},{copy:"previous",properties:null},{properties:order}];
			const expected=await reference(spec,input);
			assert.equal(expected[1].copy,"null");
			assert.equal(JSON.parse(expected[2].copy),order);
			assert.deepEqual(await pipeline(spec,input),expected);
		});
	test(lang+" serializes parsed fields exactly like the runtime, including whitespace and key order",
		{skip:lang in runtimes && !dir},async()=>{
			const samples=await import(new URL("../../json-catch-cases.mjs",import.meta.url).href);
			const spec=(samples.stringifyCases as PipelineSpec[]).find(c=>c.lang===lang);
			assert.ok(spec);
			const expected=await reference(spec,rows,[1,3,0,4]);
			assert.equal(expected[0].propertiesCopy,lang==="python"?'{"a": "a"}':'{"a":"a"}');
			for(const row of expected) {
				assert.equal(typeof row.propertiesCopy,"string");
				assert.deepEqual(JSON.parse(row.propertiesCopy),JSON.parse(row.properties));
			}
			// Only the outer JSON is decoded. Compare the strings themselves,
			// including Python's ASCII escapes and Lua's sorted object keys.
			assert.deepEqual(await pipeline(spec,rows),expected);
		});
}

for(const lang of ["javascript","typescript"] as const) {
	const defaults={lang,filter:"",sort:"",desc:false};
	for(const transform of [
		"return JSON.stringify(item)",
		"return JSON.stringify(item.properties)",
		"return JSON.stringify(item, null, 2)",
		"return JSON.parse(JSON.stringify(item))"
	]) {
		test(lang+" "+transform+" avoids the sandbox on static JSON",async()=>{
			const spec={...defaults,transform};
			const input=[{properties:[{name:"茶 杯",values:[null,1,true]}]},{properties:null},{properties:"plain text"}];
			assert.deepEqual(await pipeline(spec,input),await reference(spec,input));
		});
	}
	test(lang+" serializes selected fields and omits missing properties",async()=>{
		const spec={...defaults,transform:"return JSON.stringify({id:item.id,price:item.price})"};
		const input=[{price:123,id:"0001",keep:false},{id:2,price:null},{id:3}];
		const expected=await reference(spec,input);
		assert.deepEqual(expected,['{"id":"0001","price":123}','{"id":2,"price":null}','{"id":3}']);
		assert.deepEqual(await pipeline(spec,input,[2]),expected);
	});
	for(const onError of ["item.propertiesCopy = null","delete item.propertiesCopy",""]) {
		test(lang+" guarded assignment keeps successful results and handles exceptions with "+(onError||"empty catch"),async()=>{
			const spec={...defaults,transform:'try { item.propertiesCopy = JSON.stringify(JSON.parse(item.properties)) } catch (error) { '+onError+' } return item'};
			const input=[
				{propertiesCopy:"old",properties:'{"a": "a"}',extra:1},
				{properties:"!",propertiesCopy:"keep",extra:2},
				{properties:"!"},
				{properties:"null",propertiesCopy:false},
				{properties:'{"a": "a"}'}
			];
			const expected=await reference(spec,input);
			assert.equal(expected[0].propertiesCopy,'{"a":"a"}');
			assert.equal(expected[3].propertiesCopy,"null");
			assert.equal(expected[4].propertiesCopy,'{"a":"a"}');
			assert.deepEqual(await pipeline(spec,input),expected);
		});
	}
	test(lang+" mixes normalized, failed and runtime-only inner JSON in one batch",async()=>{
		const spec={...defaults,transform:'try { item.copy = JSON.stringify(JSON.parse(item.properties)) } catch (error) { item.copy = null } return item'};
		const input=[
			'{"a": "hello world"}','{"n":1.00,"z":-0}','{"x":"\\u0061"}','!',
			'{"2":"b","1":"a"}','{"x":1,"x":2}','{"n":9007199254740993}',
			'{"a": "hello world"}'
		].map(properties=>({properties}));
		const expected=await reference(spec,input);
		assert.deepEqual(expected.map((row:{copy:string|null})=>row.copy),[
			'{"a":"hello world"}','{"n":1,"z":0}','{"x":"a"}',null,
			'{"1":"a","2":"b"}','{"x":2}','{"n":9007199254740993}','{"a":"hello world"}'
		]);
		assert.deepEqual(await pipeline(spec,input,[4,5]),expected);
	});
	test(lang+" preserves dynamic JSON replacer behavior in the sandbox",async()=>{
		const spec={...defaults,transform:'return JSON.stringify(item, (key, value) => key === "amount" ? undefined : value)'};
		assert.deepEqual(await pipeline(spec,rows,rows.map((_,i)=>i)),await reference(spec,rows));
	});
}
