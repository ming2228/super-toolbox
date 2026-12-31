import {sampleDiagnostics} from "./jsonSampleDiagnostics.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join,basename} from "node:path";
import {LuaFactory} from "wasmoon";
import {runLua} from "../components/jsonEditor/luaRuntime.ts";
import {quickScript} from "../components/jsonEditor/quickScript.ts";
import {runtimes} from "../components/jsonEditor/scriptRuntimes.ts";
import {loadProgram,wasiScript} from "../components/jsonEditor/wasiScript.ts";
import {formatScript} from "../components/jsonEditor/formatScript.ts";
import {processJson} from "./jsonPipelineCore.ts";
import type {PipelineSpec,PipelineStats} from "./jsonPipeline.ts";
import {sampleRows} from "./jsonSampleCore.ts";
import {scriptWarnings} from "./jsonScriptLimits.ts";

const wasm=new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));
const dir=process.env.SUPER_TOOLBOX_WASI_DIR;
type Lang=PipelineSpec["lang"];
function sandbox(lang:Lang) {
	if(lang==="javascript" || lang==="typescript") return (code:string,input:string)=>quickScript(lang,code,input,[]);
	if(lang==="lua") {
		const factory=new LuaFactory();
		return (code:string,input:string)=>runLua(factory,code,input,[]);
	}
	const file=readFileSync(join(dir!,basename(runtimes[lang].url)));
	return async(code:string,input:string)=>wasiScript(await loadProgram(lang),Uint8Array.from(file).buffer,code,input,[]);
}

async function compare(spec:PipelineSpec,source:string,transformReplay=0) {
	const engine=sandbox(spec.lang);
	const formatted={...spec};
	for(const stage of ["filter","sort","transform"] as const)
		formatted[stage]=await formatScript(spec.lang,spec[stage]);
	const outputs=[];
	for(const version of [spec,formatted]) {
		const plans:string[]=[];
		const warnings=await scriptWarnings(version,false,async()=>new WebAssembly.Instance(wasm),plans);
		assert.deepEqual(warnings,[]);
		assert.ok(plans.every(s=>/可使用 AST|跳过/.test(s)),JSON.stringify({version,plans}));
		// Small fixtures fit into the preview quota. Preview runs the real
		// sandbox even when the full-document planner compiles every row.
		const probe=sampleDiagnostics(version,async()=>new WebAssembly.Instance(wasm));
		const reference=await sampleRows({parts:1,object:false,structured:false},version,async()=>source,engine,probe.observe);
		const reports=probe.result();
		assert.ok(reports);
		for(const report of reports) {
			assert.equal(report.unsupported,0);
			assert.equal(report.total,report.stage==="filter"?reference.scanned:reference.count);
			assert.equal(report.replay,report.stage==="transform"?transformReplay:0,JSON.stringify(report));
		}
		assert.equal(reference.errors,0);
		const stats:Partial<PipelineStats>={};
		const replayIds:number[]=[];
		const out=await processJson(new WebAssembly.Instance(wasm),new Blob([source]),version,async(code,input)=>{
			for(const [index] of JSON.parse(input)) replayIds.push(index);
			return engine(code,input);
		},undefined,undefined,stats);
		const result=JSON.parse(await out.text());
		assert.deepEqual(result,JSON.parse(await reference.after.text()));
		assert.ok(result.length>0);
		assert.equal(stats.replayed,0);
		assert.equal(stats.transformReplay,transformReplay);
		// Compare every deterministic diagnostic across formatting variants.
		const {selectionMs,projectionMs,sortMs,...counts}=stats;
		assert.ok(selectionMs!>=0 && projectionMs!>=0 && (sortMs??0)>=0);
		outputs.push({result,stats:counts,plans,replayIds});
	}
	assert.deepEqual(outputs[0],outputs[1]);
	return outputs[0];
}

const orderScript=`item.propertiesCopy = null;
try {
  item.propertiesCopy = JSON.parse(item.properties);
  item.propertiesCopyString = JSON.stringify(item.propertiesCopy);
  item.custom_printer_text =    typeof item.custom_printer_text === "object"      ? JSON.stringify(item.custom_printer_text)      : null;
} catch (error) {}

const d_100 = decimal(100);
item.unit_price = decimal(item.unit_price).div(d_100);
item.price = decimal(item.price).div(d_100);
item.amount = decimal(item.amount).div(d_100);

return item;`;
for(const lang of ["javascript","typescript"] as const) {
	test(lang+" order transform keeps all guarded parses accelerated after formatting",async()=>{
		const input=["[{\"a\":1}]","bad","",undefined,"false","null","1.","[1,2]"].map(properties=>
			({properties,custom_printer_text:["a","b"],unit_price:125,price:1000,amount:500}));
		const {result,replayIds}=await compare({lang,filter:"",sort:"",transform:orderScript,desc:false},JSON.stringify(input),0);
		assert.equal(result.length,8);
		assert.deepEqual(replayIds,[]);
		assert.equal(result[0].custom_printer_text,'["a","b"]');
		assert.deepEqual(result[1].custom_printer_text,["a","b"]);
	});
}

for(const lang of ["javascript","typescript","python","ruby","php","lua"] as const) {
	test(lang+" multiline filter, sort and transform match sandbox before and after formatting",
		{skip:lang in runtimes&&!dir},async()=>{
			const field=lang==="php"?"$item->price":lang==="ruby"||lang==="python"?'item["price"]':"item.price";
			const end=lang==="php"?";":"";
			const filter="return (\n  "+field+">\n  0\n)"+end;
			const sort="return (\n  "+field+" +\n  1\n)"+end;
			const transform="return (\n  "+field+"*\n  2\n)"+end;
			const {result}=await compare({lang,filter,sort,transform,desc:false},'[{"price":5},{"price":0},{"price":2}]');
			assert.deepEqual(result,[4,10]);
		});
}

test("diagnosis keeps original lines after multiline assignments and UTF-8 comments",async()=>{
	for(const [lang,code] of [
		["python","v = (\n  item['n'] # 单价\n)\nwhile True: pass\nreturn v"],
		["php","$v = (\n $item->n // 单价\n);\nwhile (true) {};\nreturn $v;"],
		["lua","local v = (\n item.n -- 单价\n)\nwhile true do end\nreturn v"],
		["ruby","v = (\n item['n'] # 单价\n)\nwhile true do end\nreturn v"]
	] as const) {
		const plans:string[]=[];
		await scriptWarnings({lang,filter:"",sort:"",desc:false,transform:code},false,async()=>new WebAssembly.Instance(wasm),plans);
		assert.match(plans[2],/原语言 · 第 4 行/,lang);
	}
});

for(const [lang,transform] of [
	["javascript","item.copy =\n (item.price + /* tax */ 1);\nreturn {\n price: item.copy,\n}"],
	["typescript","item.copy =\n (item.price + /* tax */ 1);\nreturn {\n price: item.copy,\n}"],
	["python",'item[\n "copy"\n] = (\n item["price"] + # tax\n 1\n)\nreturn item["copy"]'],
	["ruby",'item["copy"] =\n item["price"] + # tax\n 1\nreturn item["copy"]'],
	["php",'$item->copy =\n $item->price + /* tax */\n 1;\nreturn $item->copy;'],
	["lua","item.copy =\n item.price + -- tax\n 1\nreturn item.copy"]
] as const) {
	test(lang+" reads a newly assigned field across multiline expressions and comments",
		{skip:lang in runtimes&&!dir},async()=>{
			const {result}=await compare({lang,filter:"",sort:"",transform,desc:false},'[{"price":8}]');
			assert.deepEqual(result,lang==="javascript"||lang==="typescript"?[{price:9}]:[9]);
		});
}

test("handled exceptions preserve the first failing line per row",async()=>{
	const transform=orderScript.replace("} catch","  item.unit_id = JSON.parse(item.unit_id);\n} catch");
	const spec:PipelineSpec={lang:"javascript",transform,filter:"",sort:"",desc:false};
	const common={unit_price:100,price:200,amount:300,custom_printer_text:[]};
	const fixtures=[["[]","43"],["{}","bad"],["[]",""],["bad","bad"]].map(([properties,unit_id])=>({...common,properties,unit_id}));
	const raw=JSON.stringify(fixtures);
	const probe=sampleDiagnostics(spec,async()=>new WebAssembly.Instance(wasm));
	const result=await sampleRows({parts:1,object:false,structured:false},spec,async()=>raw,sandbox(spec.lang),probe.observe);
	assert.equal(result.errors,0);
	const report=probe.result()![0];
	assert.equal(report.total,4);
	assert.equal(report.handled,3,JSON.stringify(report));
	assert.deepEqual(report.reasons.map(r=>[r.line,r.count]).sort(),[[3,1],[6,2]]);
	const {replayIds}=await compare(spec,raw,0);
	assert.deepEqual(replayIds,[]);
});

for(const [lang,transform] of [
	[
		"javascript",
		"try {\n  item.properties = JSON.parse(item.properties)\n} catch (error) {\n  item.properties = null\n}\nreturn item"
	],
	[
		"typescript",
		"try {\n  item.properties = JSON.parse(item.properties)\n} catch (error) {\n  item.properties = null\n}\nreturn item"
	],
	[
		"python",
		"try:\n    item['properties'] = json.loads(item['properties'], parse_float=_decimal)\nexcept Exception:\n    item['properties'] = None\nreturn item"
	],
	[
		"ruby",
		"begin\n  item['properties'] = JSON.parse(item['properties'], decimal_class: ToolboxDecimal)\nrescue StandardError\n  item['properties'] = nil\nend\nreturn item"
	],
	[
		"php",
		"try { $item->properties = json_decode_exact($item->properties); } catch (Throwable $e) { $item->properties = null; } return $item;"
	],
	[
		"lua",
		"local ok, parsed = tryParseJson(item.properties)\nif ok then item.properties = parsed else item.properties = null end\nreturn item"
	]
] as const) {
	test(lang+" caught invalid JSON handled by AST is not a replay",
		{skip:lang in runtimes&&!dir},async()=>{
			const spec={lang,filter:"",sort:"",transform,desc:false};
			const raw='[{"properties":"[1]"},{"properties":"invalid"}]';
			const probe=sampleDiagnostics(spec,async()=>new WebAssembly.Instance(wasm));
			const result=await sampleRows({parts:1,object:false,structured:false},spec,async()=>raw,sandbox(lang),probe.observe);
			assert.equal(result.errors,0);
			const report=probe.result()![0];
			assert.equal(report.handled,1,JSON.stringify(report));
			assert.equal(report.replay,0);
			const actual=await processJson(new WebAssembly.Instance(wasm),new Blob([raw]),spec,async()=>{throw Error("unexpected replay")});
			assert.deepEqual(JSON.parse(await actual.text()),JSON.parse(await result.after.text()));
		});
}

for(const lang of ["javascript","typescript","python","ruby","php","lua"] as const) {
	test(lang+" sample replay on mixed numeric types matches full execution and original language",
		{skip:lang in runtimes&&!dir},async()=>{
			const field=lang==="php"?"$item->price":lang==="ruby"||lang==="python"?'item["price"]':"item.price";
			const transform="return "+field+" * 2"+(lang==="php"?";":"");
			const spec={lang,transform,filter:"",sort:"",desc:false};
			const {replayIds}=await compare(spec,'[{"price":2},{"price":"3"}]',1);
			assert.deepEqual(replayIds,[1]);
		});
}

// Compare the optimized output to the actual sandbox without feeding the
// optimized values back to the reference implementation.
async function verifyGuard(lang:Lang,transform:string,rows:unknown[],caught:number) {
	const spec={lang,filter:"",sort:"",transform,desc:false};
	const raw=JSON.stringify(rows);
	const probe=sampleDiagnostics(spec,async()=>new WebAssembly.Instance(wasm));
	const reference=await sampleRows({parts:1,object:false,structured:false},spec,async()=>raw,sandbox(lang),probe.observe);
	const report=probe.result()![0];
	const details=transform+" "+JSON.stringify(report);
	assert.equal(reference.errors,0,details);
	assert.equal(report.handled,caught,details);
	assert.equal(report.replay+report.unsupported,0,details);
	const actual=await processJson(new WebAssembly.Instance(wasm),new Blob([raw]),spec,async()=>{throw Error(details)});
	assert.deepEqual(JSON.parse(await actual.text()),JSON.parse(await reference.after.text()),details);
}

for(const lang of ["javascript","typescript"] as const) {
	for(const [label,expr,value] of [
		["JSON","JSON.parse(item.source)","3."],
		["BigInt","BigInt(item.source)","3.5"],
		["decimal","decimal(item.source)","xyz"],
		["date","new Date(item.source).toISOString()","invalid"],
		["dayjs","dayjs(item.source).toISOString()","invalid"],
		["field","item.source.n",null],
		["method","item.source.trim()",false],
		["reduce","item.source.reduce((a,b)=>a+b)",[]],
		["array","item.source.map(x=>x+1)",null]
	] as const) {
		test(lang+" handles "+label+" exceptions without skipping earlier writes",async()=>{
			await verifyGuard(lang,"try { item.first=1; item.x="+expr+"; item.last=2; } catch (_) { item.x=null; item.error=true; } item.after=3; return item",[{source:value,x:8}],1);
		});
	}
	test(lang+" nested catch throws to outer handler and preserves changes",async()=>{
		await verifyGuard(lang,`try {
			item.before=1;
			try { item.x=JSON.parse(item.a); item.mid=2; }
			catch (_) { item.inner=true; item.y=BigInt(item.b); }
			item.ok=true;
		} catch (_) { delete item.x; item.failed=true; }
		item.after=3;
		return item`,[{x:2,a:"bad",b:"bad"},{a:"bad",b:"42"},{a:"true",b:"bad"}],2);
	});
	test(lang+" does not swallow nonthrowing division or unsupported operations",async()=>{
		const transform="try {item.a=1/item.zero>0;item.after=1} catch (_) {item.after=2} return item";
		const {result}=await compare({lang,filter:"",sort:"",desc:false,transform},'[{"zero":0}]',1);
		assert.equal(result[0].after,1);
	});
}

for(const lang of ["javascript","typescript","python","ruby","php","lua"] as const) {
	test(lang+" real order script handles mixed IDs and keeps previous writes",
		{skip:lang in runtimes&&!dir},async()=>{
			const {guardCases}=await import(new URL("../../json-catch-cases.mjs",import.meta.url).href);
			const {transform}=guardCases().find((s:PipelineSpec)=>s.lang===lang);
			const rows=["42","broken","1.","true","false","null","[]","{}","3.14","",'"str"'].map(unit_id=>({price:2,unit_id,quantity:2,amount:100}));
			await verifyGuard(lang,transform,rows,3);
		});
}

for(const lang of ["javascript","typescript"] as const) {
	test(lang+" local BigInt, coercion and explicit throw",async()=>{
		await verifyGuard(lang,"try {item.a=JSON.parse(1n)===1; item.b=JSON.parse(decimal(1))===1; const x=BigInt(item.text); item.value=x;} catch (_) {item.failed=true;} return item",[{text:"0x10"},{text:"bad"}],1);
		await verifyGuard(lang,'try { item.a=1; if(item.bad) throw new Error("invalid"); item.b=2; } catch { item.failed=true; } return item',[{bad:true},{bad:false}],1);
		await verifyGuard(lang,"try { item.first=1; JSON.parse(item.s); item.next=2; } catch (_) {} return item",[{s:"1."},{s:"1"}],1);
	});
}

for(const [lang,script] of [
	["python","try:\n    item['a'] = json.loads(item['s'])\n    item['ok']=1\nexcept json.JSONDecodeError:\n    item['a']=None\nreturn item"],
	["ruby","begin\n  item['a'] = JSON.parse(item['s'])\n  item['ok']=1\nrescue JSON::ParserError\n  item['a']=nil\nend\nreturn item"],
	["php","try { $item->a=json_decode_exact($item->s); $item->ok=1;} catch(JsonException $e){ $item->a=null;} return $item;"]
] as const) {
	test(lang+" typed JSON handler",{skip:!dir},async()=>{
		await verifyGuard(lang,script,[{s:"bad"},{s:"1"}],1);
	});
}

for(const [lang,transform] of [
	["python","try:\n    try:\n        item['a'] = json.loads(item['a'])\n    except Exception:\n        item['b'] = json.loads(item['b'])\nexcept Exception:\n    item.pop('b', None)\nreturn item"],
	["ruby","begin\n begin\n  item['a']=JSON.parse(item['a'])\n rescue\n  item['b']=JSON.parse(item['b'])\n end\nrescue\n item.delete('b')\nend\nreturn item"],
	["php","try{try{$item->a=json_decode_exact($item->a);}catch(Throwable $e){$item->b=json_decode_exact($item->b);}}catch(Throwable $e){unset($item->b);}return $item;"],
	["lua","local ok, parsed = tryParseJson(item.a)\nif ok then item.a = parsed else\n local ok, parsed = tryParseJson(item.b)\n if ok then item.b = parsed else item.b = nil end\nend\nreturn item"]
] as const) {
	test(lang+" nested parse failures and omission",{skip:lang in runtimes&&!dir},async()=>{
		await verifyGuard(lang,transform,[{a:"1",b:"bad"},{a:"bad",b:"2"},{a:"bad",b:"bad"}],2);
	});
}
