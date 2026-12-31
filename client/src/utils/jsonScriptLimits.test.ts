import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {scriptWarnings} from "./jsonScriptLimits.ts";

const module=new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));
const load=async()=>new WebAssembly.Instance(module);
const spec={lang:"javascript" as const,filter:"",sort:"",desc:false,transform:""};
const probe=(transform:string)=>scriptWarnings({...spec,transform},false,load);

test("short scripts skip WASM and 128 statements including return still fit",async()=>{
	assert.deepEqual(await scriptWarnings({...spec,filter:"return true"},false,async()=>assert.fail()),[]);
	const updates="item.id=item.id+1;".repeat(127);
	assert.deepEqual(await probe(updates+"return item"),[]);
	assert.deepEqual(await probe(updates+"item.id=item.id+1;return item"),["转换脚本超过 128 条语句上限"]);
	assert.deepEqual(await probe("\n".repeat(200)+"return '"+ ";".repeat(200)+"'"),[]);
});

test("probe reports each over-limit stage using UTF-8 bytes and checks actual fallback",async()=>{
	const filter="return true".padEnd(4096);
	assert.deepEqual(await scriptWarnings({...spec,filter},false,load),[]);
	const warnings=await scriptWarnings({...spec,filter:filter+" ",sort:"return "+ "1+".repeat(100)+"1",
		transform:"return '"+"汉".repeat(1400)+"'"},false,load);
	assert.deepEqual(warnings,["过滤脚本共 4097 字节，超过 4096 字节上限","排序脚本中的单个表达式超过 192 个词法单元上限","转换脚本共 4209 字节，超过 4096 字节上限"]);
	assert.deepEqual(await probe("/*"+"a".repeat(300)+"*/return item"),[]);
});

test("planner distinguishes skipped, accelerated and unsupported stages",async()=>{
	const plans:string[]=[];
	assert.deepEqual(await scriptWarnings({...spec,filter:"return item.id > 1",transform:"item.a += 1;\nwhile(item.a<3) item.a++;\nreturn item"},false,load,plans),[]);
	assert.match(plans[0],/可使用 AST/);
	assert.match(plans[1],/跳过/);
	assert.match(plans[2],/原语言/);
});

test("diagnosis warns about an unbound parse argument without carrying it to the next script",async()=>{
	const instance=await load();
	for(const prefix of ["","const properties=item.properties;"]) {
		const plans:string[]=[];
		const transform=prefix+"item.copy=null; try{item.copy=JSON.parse(properties)}catch(_){} item.price/=100;return item";
		assert.deepEqual(await scriptWarnings({...spec,transform},false,async()=>instance,plans),[]);
		assert.equal(plans[2].includes("properties 未声明"),!prefix);
		assert.equal(plans[2].includes("item.properties"),!prefix);
	}
});
