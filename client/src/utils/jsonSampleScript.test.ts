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
import {sampleScript} from "./jsonSampleScript.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

const dir=process.env.SUPER_TOOLBOX_WASI_DIR;
const javascript=[
	'if (index === 3) throw Error(); return index === 4 ? 1 : index > 4 && length === 12',
	'if (index === 3) throw Error(); return index === 4 ? false : item',
	'if (key === "bad") throw Error(); return value'
];
const scripts={
	javascript,typescript:javascript,
	python:[
		'if index == 3: raise ValueError()\nreturn 1 if index == 4 else index > 4 and length == 12',
		'if index == 3: raise ValueError()\nreturn False if index == 4 else item',
		'if key == "bad": raise ValueError()\nreturn value'
	],
	lua:[
		'if index == 3 then error("x") end if index == 4 then return 1 end return index > 4 and length == 12',
		'if index == 3 then error("x") end if index == 4 then return false end return item',
		'if key == "bad" then error("x") end return value'
	],
	ruby:[
		'raise "x" if index == 3\nreturn 1 if index == 4\nreturn index > 4 && length == 12',
		'raise "x" if index == 3\nreturn false if index == 4\nreturn item',
		'raise "x" if key == "bad"\nreturn value'
	],
	php:[
		'if ($index === 3) throw new Exception(); return $index === 4 ? 1 : $index > 4 && $length === 12;',
		'if ($index === 3) throw new Exception(); return $index === 4 ? false : $item;',
		'if ($key === "bad") throw new Exception(); return $value;'
	]
};

async function run(lang:PipelineSpec["lang"],code:string,input:string) {
	if(lang==="lua") return runLua(new LuaFactory(),code,input,[]);
	if(lang==="javascript" || lang==="typescript") return quickScript(lang,code,input,[]);
	const runtime=runtimes[lang];
	const bytes=readFileSync(join(dir!,new URL(runtime.url).pathname.split("/").at(-1)!));
	assert.equal(createHash("sha256").update(bytes).digest("hex"),runtime.hash);
	return wasiScript(await loadProgram(lang),Uint8Array.from(bytes).buffer,code,input,[]);
}

const nonFinite = {
	javascript:"return item / 0",
	typescript:"return item / 0",
	python:'return float("nan") if item == 0 else float("inf")',
	php:"return $item == 0 ? NAN : INF;",
	ruby:"return item == 0 ? Float::NAN : Float::INFINITY",
	lua:"return item / 0"
};
for(const lang of Object.keys(scripts) as PipelineSpec["lang"][]) {
	test(lang+" preview and full sort normalize non-finite keys before serialization",{skip:lang in runtimes && !dir},async()=>{
		const spec={lang,filter:"",sort:nonFinite[lang],transform:"",desc:false};
		const batch="[[0,null,0],[1,null,1]]";
		for(const code of [sampleScript(spec,"sort",false,2,100,10001),pipelineScript(spec,false,2,false)]) {
			assert.deepEqual(JSON.parse(await run(lang,code,batch)),[[true,null],[true,null]]);
		}
	});

	test(lang+" preview stops on hit and error budgets, preserving failed attempts",{skip:lang in runtimes && !dir},async()=>{
		const [filter,sort,transform]=scripts[lang];
		const spec={lang,filter,sort,transform,desc:false};
		const batch='[[2,"bad",1],[3,"ok",false],[4,"c",null],[5,"d",5],[6,"e",6]]';
		const sample=async(stage:"filter"|"sort"|"transform",quota:number,errors:number)=>
			JSON.parse(await run(lang,sampleScript(spec,stage,stage==="transform",12,quota,errors),batch));
		assert.deepEqual(await sample("filter",1,3),[[true,false],[false,null],[false,null],[true,true]]);
		assert.deepEqual(await sample("filter",1,2),[[true,false],[false,null],[false,null]]);
		assert.deepEqual(await sample("sort",3,2),[[true,1],[false,null],[true,null],[true,5]]);
		assert.deepEqual(await sample("transform",2,2),[[false,null],[true,false],[true,null]]);
	});
}
test("preview exits on the 10001st exception and avoids running extra rows",async()=>{
	const spec:PipelineSpec={lang:"javascript",filter:"throw Error()",sort:"",transform:"return index",desc:false};
	const source=JSON.stringify(Array.from({length:11000},(_,i)=>[i,null,i]));
	assert.equal(JSON.parse(await run(spec.lang,sampleScript(spec,"filter",false,11000,100,10001),source)).length,10001);
	assert.equal(JSON.parse(await run(spec.lang,sampleScript(spec,"transform",false,11000,100,10001),source)).length,100);
});
test("Lua sample guard is private and resource errors fail the batch",async()=>{
	const spec:PipelineSpec={lang:"lua",filter:"return pcall == nil and _sampleRows == nil",sort:"",transform:"",desc:false};
	const wrap=()=>sampleScript(spec,"filter",false,1,100,10001);
	assert.deepEqual(JSON.parse(await run("lua",wrap(),"[[0,null,1]]")),[[true,true]]);
	spec.filter='error("not enough memory")';
	await assert.rejects(run("lua",wrap(),"[[0,null,1]]"),/not enough memory/);
});
