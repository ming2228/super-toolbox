import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {basename,join} from "node:path";
import {test} from "node:test";
import {LuaFactory} from "wasmoon";
import {runLua} from "../components/jsonEditor/luaRuntime.ts";
import {quickSession} from "../components/jsonEditor/quickScript.ts";
import {runtimes} from "../components/jsonEditor/scriptRuntimes.ts";
import {loadProgram,wasiScript} from "../components/jsonEditor/wasiScript.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";
import {processJson} from "./jsonPipelineCore.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

type Language = PipelineSpec["lang"];
const wasi = process.env.SUPER_TOOLBOX_WASI_DIR;
const wasm = new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));

async function runtime(lang:Language) {
	if (lang==="javascript" || lang==="typescript") {
		const run = await quickSession(lang);
		return (code:string,input:string) => run(code,input,[]);
	}
	if (lang==="lua") {
		const lua = new LuaFactory();
		return (code:string,input:string) => runLua(lua,code,input,[]);
	}
	if (!wasi) return;
	const runtime = runtimes[lang];
	const bytes = readFileSync(join(wasi,basename(runtime.url)));
	assert.equal(createHash("sha256").update(bytes).digest("hex"),runtime.hash);
	const program = await loadProgram(lang);
	const buffer = Uint8Array.from(bytes).buffer;
	return async (code:string,input:string) => wasiScript(program,buffer,code,input,[]);
}

const js = [
	'return item.text.padStart(12,"xy").padEnd(15,"0")',
	'return item.text.repeat(2).concat(item.n, "!")',
	'return item.text.charCodeAt(0)',
	'return item.text.codePointAt(0)',
	'return item.text.indexOf("a",3)',
	'return item.text.endsWith("a",3)',
	'return item.text.split("a",2)',
	'return item.list.concat([3,4], 1)',
	'return item.list.lastIndexOf(1,-2)',
	'return item.list.includes(1,2)',
	'return item.text.replace(/\\d{2}$/g,"#")',
	'return item.text.replace(/\\d{2}/g,"#")',
	'return /[0-9a-fA-F]{3}$/.test(item.text)',
	'return item.number.replace(/\\D+/g,"")'
];
const examples:Record<Language,string[]> = {
	javascript:js, typescript:js,
	lua:[
		'return utf8.char(20013, 23383, 128512)',
		'return utf8.codepoint(item.text)',
		'return string.format("%s-%04d:%02X%%",item.text,item.n,31)',
		'return string.rep(item.text,2,"-")',
		'return string.gsub(item.text,"a","b")',
		'return array()'
	],
	python:['return item["text"].find("a")','return item["text"].rfind("a")',
		'return item["text"].count("a")','return item["text"].removeprefix("a")',
		'return item["text"].removesuffix("a")'],
	ruby:['return item["text"].reverse()','return item["text"].delete_suffix("a")',
		'return item["text"].delete_prefix("a")'],
	php:['return str_repeat($item->text, 2);','return str_replace("a","b",$item->text);',
		'return strpos($item->text,"a");','return ltrim($item->text);','return rtrim($item->text);']
};
const rows = ["🍵aaa123","aaa2345","茶89a"," no "].map((text,i)=>({
	text,n:i-2,list:[1,3,1,1],number:"茶a12-34"
}));
for (const lang of Object.keys(examples) as Language[]) {
	test(lang+" P2 builtins match the original engine without row fallback",async t=>{
		const run = await runtime(lang);
		if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR to compare the original engine");
		const input = JSON.stringify(rows.map((v,i)=>[i,null,v]));
		const source = new Blob([JSON.stringify(rows)]);
		for (const transform of examples[lang]) {
			await t.test(transform,async ()=>{
				const spec = {lang,transform,filter:"",sort:"",desc:false};
				const expected = await run(pipelineScript(spec,false,rows.length,true),input);
				const result = await processJson(new WebAssembly.Instance(wasm),source,spec,
					async ()=>assert.fail("unexpected sandbox fallback"));
				assert.deepEqual(JSON.parse(await result.text()), JSON.parse(expected));
			});
		}
	});
}
