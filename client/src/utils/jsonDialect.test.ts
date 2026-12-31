import {documentExamples} from "./jsonExamples.ts";
import {dialectCases} from "../../json-catch-cases.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {basename,join} from "node:path";
import {test} from "node:test";
import {compareLosslessNumber,isLosslessNumber,parse} from "lossless-json";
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

// A Decimal may have trailing zeroes, or Ruby may emit scientific notation.
// Compare numbers exactly, without tolerating a string in place of a number.
function equal(actual:unknown, expected:unknown) {
	if (isLosslessNumber(expected)) {
		assert.ok(isLosslessNumber(actual));
		assert.equal(compareLosslessNumber(actual,expected),0,actual.value+" != "+expected.value);
	} else if (Array.isArray(expected)) {
		assert.ok(Array.isArray(actual));
		assert.equal(actual.length,expected.length);
		expected.forEach((v,i)=>equal(actual[i],v));
	} else assert.deepEqual(actual,expected);
}

const orders = [
	{price:"12.30",qty:3,values:[12,-1,5]},
	{price:"0.05",qty:0,values:[]},
	{price:"-2.07",qty:-1,values:[-42]},
	{price:"9007199254740993.01",qty:7,values:[0,1,-1]}
];
const examples = {
	python:{
		decimal:'return (Decimal(item["price"]) + Decimal("0.1") - Decimal("0.2")) * 2',
		division:'return Decimal(item["price"]) / 2',
		count:'return len(item["values"])',
		sum:'return sum(item["values"])',
		conditional:'qty = item["qty"]\nreturn qty * 2 if qty > 0 else index',
		repeat:'return Decimal(item) / 3'
	},
	ruby:{
		decimal:'return (BigDecimal(item["price"]) + BigDecimal("0.1") - BigDecimal("0.2")) * 2',
		division:'return BigDecimal(item["price"]) / 2',
		count:'return item["values"].length',
		sum:'return item["values"].sum',
		conditional:'qty = item["qty"]\nreturn qty > 0 ? qty * 2 : index',
		repeat:'return BigDecimal(item) / 3'
	},
	php:{
		decimal:'return decimal($item->price)->add("0.1")->sub("0.2")->mul(2);',
		// The bundled ExactDecimal exposes add/sub/mul. Exercise PHP's own / separately.
		division:'return $item->qty / 2;',
		count:'return count($item->values);',
		sum:'return array_sum($item->values);',
		conditional:'$qty = $item->qty; return $qty > 0 ? $qty * 2 : $index;'
	},
	lua:{
		decimal:'return decimal(item.price):plus("0.1"):minus("0.2"):times(2)',
		division:'return decimal(item.price):div(2)',
		count:'return #item.values',
		sum:'local total = 0\nfor _, v in ipairs(item.values) do total = total + v end\nreturn total',
		conditional:'local qty = item.qty\nreturn qty > 0 and qty * 2 or index',
		repeat:'return decimal(item):div(3)'
	}
};
const answers = {
	decimal:"[24.4,-0.1,-4.34,18014398509481985.82]",
	division:"[6.15,0.025,-1.035,4503599627370496.505]",
	count:"[3,0,1,3]",sum:"[16,0,-42,0]", conditional:"[6,1,2,14]"
};

function input(rows:unknown[]) {
	return JSON.stringify(rows.map((row,i)=>[i,null,row]));
}

for (const lang of ["python","ruby","php","lua"] as const) {
	const engine = runtime(lang);
	for (const operation of ["decimal","division","count","sum","conditional"] as const) {
		const spec = {lang,transform:examples[lang][operation],filter:"",sort:"",desc:false};
		const answer = parse(lang==="php" && operation==="division" ? "[1.5,0,-0.5,3.5]" : answers[operation]);
		test(lang+" runtime "+operation,async t=>{
			const run = await engine;
			if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR for the WASI oracle");
			const output = await run(pipelineScript(spec,false,orders.length,true),input(orders));
			equal(parse(output),answer);
		});
		test(lang+" WASM "+operation+" without replay",async ()=>{
			const output = await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(orders)]),spec,
				async ()=>assert.fail("Unexpected replay of "+spec.transform));
			equal(parse(await output.text()),answer);
		});
	}
}

// Use the exact benchmark programs, with a filtered row, a duplicate ID and a
// tie. Guard against replacing the original index with the output position.
const benchmark = [
	{order_id:"33333333333333333333",quantity:1,amount:100},
	{order_id:"filtered",quantity:2,amount:500},
	{order_id:"tea",quantity:1,amount:250},
	{order_id:"33333333333333333333",quantity:1,amount:250}
];
const expected = parse('[["tea",2,3,1.25],["33333333333333333333",3,4,1.25],["33333333333333333333",0,1,1.25]]');
for (const spec of dialectCases as PipelineSpec[]) {
	test(spec.lang+" runtime benchmark filter, stable sort and transform",async t=>{
		const run = await runtime(spec.lang);
		if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR for the WASI oracle");
		const keys:[boolean,number|null][] = JSON.parse(await run(
			pipelineScript(spec,false,benchmark.length,false),input(benchmark)));
		assert.deepEqual(keys,[[true,100],[false,null],[true,250],[true,250]]);
		const selected = keys.map(([keep,key],i)=>({keep,key,i})).filter(x=>x.keep)
			.sort((a,b)=>(spec.desc ? -1 : 1)*(a.key!-b.key!)).map(({i})=>[i,null,benchmark[i]]);
		const output = await run(pipelineScript(spec,false,benchmark.length,true),JSON.stringify(selected));
		equal(parse(output),expected);
	});
	test(spec.lang+" WASM benchmark pipeline without replay",async ()=>{
		const output = await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(benchmark)]),spec,
			async ()=>assert.fail("Unexpected benchmark replay of "+spec.lang));
		equal(parse(await output.text()),expected);
	});
}

// Compare exact results and delegated row IDs. In particular, a fallback of
// the entire batch would give the right output but hide a performance bug.
type Scenario = [script:string, rows:unknown[], replay?:number[]];
const codes=["SKU123","2019年11月","a99b88",""];
const numbers = [[3,-1,2,2],[],[0],[7,8,42]];
const tags = [["茶","☕","茶"],[],["","black","tea"]];
const products = [[{p:2},{p:5}],[],[{p:0}]];
const timestamps = [0,-1,951782400,1800000000,2147483647];
const monetary=["-1.245","1.245","1.255","1.2445","0.005","-0.001","9.999","1e-7","33333333333333333333"];
const scenarios:Record<keyof typeof examples,Scenario[]> = {
	python:[
		['return Decimal(item).quantize(Decimal("0.01"))',monetary],
		['return Decimal(item).quantize(Decimal("0.010"))',monetary],
		["import re\nreturn re.sub('[0-9]+','X',item)",codes],
		["return json.loads(item)",['[1,2]','123','true']],
		["return sum(item)",[[0.1,0.2],[1.2,-1.2],[]]],
		["item['amount']=Decimal(item['price'])+Decimal('0.1')\nreturn item",[{price:"1.2"}]],
		["return [x['p'] for x in item]",products],
		["return sum(x['p'] for x in item)",products],
		["return [v for v in item if v > 2]",numbers],
		["return list(map(lambda v:v+1,item))",numbers],
		["return all(v>1 for v in item)",numbers],
		["return any(v>1 for v in item)",numbers],
		["s=0\nfor v in item:\n    s += v\nreturn s",numbers],
		["def f(x):\n    return x+x\nreturn f(item)",[0,-4,2]],
		["return sorted(set(item))",numbers],
		["return '|'.join(item)",tags],
		["import time\nreturn time.strftime('%Y-%m-%d %H:%M:%S',time.gmtime(item))",timestamps,[1]],
		["return [abs(v) for v in item]",numbers,[0,1,2,3]]
	],
	ruby:[
		["return BigDecimal(item).round(2)",monetary],
		["return item.gsub(/[0-9]+/,'X')",codes],
		["return JSON.parse(item)",['[1,2]','123','true']],
		["return item.sum",[[0.1,0.2],[1.2,-1.2],[]]],
		["return item.map {|v|v+1}",numbers],
		["return item.select {|v|v>1}",numbers],
		["return item.find {|v|v>1}",numbers],
		["return item.all? {|v|v>1}",numbers],
		["return item.any? {|v|v>1}",numbers],
		["return item.inject(0) {|s,v|s+v}",numbers],
		["s=0; item.each { |v| s+=v }; return s",numbers],
		["f=->(x){x+x};return f.call(item)",[0,-4,2]],
		["return item.uniq",numbers],
		["return item.sort",numbers],
		["return item.join('|')",tags],
		["return Time.at(item).utc.strftime('%Y-%m-%d %H:%M:%S')",timestamps,[1]],
		["return item.map {|v| v.abs}",numbers],
		["return item.map {|v| v.abs()}",numbers,[0,1,2,3]]
	],
	php:[
		["sort($item); return $item;",numbers],
		["return preg_replace('/[0-9]+/','X',$item);",codes],
		["return json_decode_exact($item);",['[1,2]','123','true']],
		["return array_map(fn($v)=>$v->p,$item);",products],
		["return array_values(array_filter($item,fn($v)=>$v>1));",numbers],
		["return array_reduce($item,fn($s,$v)=>$s+$v,0);",numbers],
		["$s=0;foreach($item as $v){$s+=$v;}return $s;",numbers],
		["$f=fn($x)=>$x+$x;return $f($item);",[0,-4,2]],
		["return array_values(array_unique($item));",numbers],
		["return array_slice($item,-2);",numbers],
		["return implode('|',$item);",tags],
		["return gmdate('Y-m-d H:i:s',$item);",timestamps,[1]],
		// Missing array_values means non-contiguous keys become a JSON object.
		["return array_filter($item,fn($v)=>$v>1);",numbers,[0,1,2,3]]
	],
	lua:[
		["return decimal(item):toFixed(2)",monetary],
		["table.sort(item); return item",numbers],
		["local out=array(); for i,v in ipairs(item) do out[i]=v*2 end;return out",numbers],
		["return string.gsub(item,'[0-9]+','X')",codes],
		["local s=0; for _,v in ipairs(item) do s=s+v.p end; return s",products],
		["local function f(x) return x+x end;return f(item)",[0,-4,2]],
		["return table.concat(item,'|')",tags],
		["return table.concat(item,'|',2,3)",[tags[0],tags[2]]],
		["local s=0; for _,v in ipairs(item) do s=s+_ end; return s",numbers,[0,1,2,3]]
	]
};

for (const lang of ["python","ruby","php","lua"] as const) {
	const engine = runtime(lang);
	// PHP switches to float on 32-bit overflow. Other languages materialise
	// very small numbers differently, so unsupported sums must delegate.
	const values = lang==="php" ? [2147483647,1] : lang==="lua" ? [0.5,1.25] : [1e-60,1];
	const cases:Scenario[] = [...scenarios[lang],[examples[lang].sum,[{values:[3]},{values},{values:[1,2]}],[1]]];
	if (lang!=="php") cases.push([examples[lang].repeat,["3","1","-12"],lang==="ruby"?[1]:[]]);
	for (const [transform,rows,replay=[]] of cases) {
		test(lang+" WASM vs runtime: "+transform.replaceAll("\n"," "),async t=>{
			const run = await engine;
			if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR for the WASI oracle");
			const spec = {lang,transform,filter:"",sort:"",desc:false};
			const expected = await run(pipelineScript(spec,false,rows.length,true),input(rows));
			const fallback:number[] = [];
			const result = await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(rows)]),spec,async (code,text)=>{
				for (const [i] of JSON.parse(text)) fallback.push(i);
				return run(code,text);
			});
			equal(parse(await result.text()),parse(expected));
			assert.deepEqual(fallback,replay);
		});
	}
}

test("Lua UTC dates and time differences match Wasmoon without replay",async ()=>{
	const run = (await runtime("lua"))!;
	const rows = [-1,0,999,1700000000123,2147483648000,4102444800000].map(ms=>({ms,t:Math.floor(ms/1000)}));
	for (const transform of [
		'return os.date("!%Y-%m-%d %H:%M:%S",item.t)',
		'return os.date("!%Y-%m-%d %H:%M:%S",math.floor(item.ms/1000)+28800)',
		'return os.difftime(item.t,1700000000)',
	]) {
		const spec = {lang:"lua" as const,transform,filter:"",sort:"",desc:false};
		const expected = await run(pipelineScript(spec,false,rows.length,true),input(rows));
		const output = await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(rows)]),spec,
			async ()=>assert.fail("Unexpected replay of "+transform));
		equal(parse(await output.text()),parse(expected));
	}
});

// Run the actual editor examples against the bundled language engines. A
// correct result obtained by delegating the entire batch still fails this test.
for (const lang of ["python","ruby","php","lua"] as const) {
	test(lang+" generated guarded templates agree with runtime without replay",async t=>{
		const run=await runtime(lang);
		if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR for the WASI oracle");
		const rows=[
			{price:12.5,quantity:2,tags:[null,1],flag:false,shop:{name:'A"茶'}},
			{price:0,quantity:0,tags:[],flag:true,shop:null},
			{price:null,quantity:1,tags:null,flag:null},
			{price:1.125,quantity:3,tags:[false],shop:{name:"B"}},
			{}
		];
		const source=JSON.stringify(rows);
		const scripts=documentExamples(source,lang,"transform");
		const filters=documentExamples(source,lang,"filter");
		const sorts=documentExamples(source,lang,"sort");
		for (const title of ["提取 flag","提取 shop.name","tags 的长度","计算 price × quantity","将前 3 个字段提取为数组",...(lang==="lua"?[]:["price 转为字符串"])]) {
			const transform=scripts.find(e=>e.title===title)?.code;
			assert.ok(transform,title);
			const spec={lang,transform,filter:"",sort:"",desc:false};
			const expected=await run(pipelineScript(spec,false,rows.length,true),input(rows));
			const out=await processJson(new WebAssembly.Instance(wasm),new Blob([source]),spec,
				async ()=>assert.fail("Unexpected replay of "+transform));
			equal(parse(await out.text()),parse(expected));
		}
		// Direct selection templates may require mandatory fields, unlike the
		// guarded transformations above. Keep only complete rows for them.
		const complete=rows.slice(0,4);
		const filter=filters.find(e=>e.title.startsWith("price 大于 "))?.code;
		const sort=sorts.find(e=>e.title==="计算 price × quantity")?.code;
		assert.ok(filter && sort);
		const spec={lang,filter,sort,transform:"",desc:true};
		const expected=await run(pipelineScript(spec,false,complete.length,false),input(complete));
		equal(parse(expected),parse("[[true,25],[false,null],[false,null],[true,3.375]]"));
		const out=await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(complete)]),spec,
			async ()=>assert.fail("Unexpected replay of "+filter+" and "+sort));
		assert.deepEqual(JSON.parse(await out.text()),[complete[0],complete[3]]);
	});
}

test("PHP ExactDecimal string cast keeps the original exponent spelling", async t=>{
	const run=await runtime("php");
	if (!run) return t.skip("Set SUPER_TOOLBOX_WASI_DIR for the WASI oracle");
	const records=['{"price":1E05}','{"price":1e5}','{"price":-0}'];
	const source="["+records.join(",")+"]";
	const batch="["+records.map((row,i)=>`[${i},null,${row}]`).join(",")+"]";
	const transform=documentExamples(source,"php","transform").find(e=>e.title==="price 转为字符串")!.code;
	const spec={lang:"php" as const,filter:"",sort:"",desc:false,transform};
	const expected=JSON.parse(await run(pipelineScript(spec,false,records.length,true),batch));
	assert.deepEqual(expected,["1E05","1e5","-0"]);
	const out=await processJson(new WebAssembly.Instance(wasm),new Blob([source]),spec,
		async ()=>assert.fail("Unexpected PHP string cast replay"));
	assert.deepEqual(JSON.parse(await out.text()),expected);
});

test("Lua decimal methods remain observable on guarded access",async ()=>{
	const run=(await runtime("lua"))!;
	const transform=documentExamples('[{"price":{"eq":1}}]',"lua","transform").find(e=>e.title==="提取 price.eq")!.code;
	const spec={lang:"lua" as const,filter:"",sort:"",desc:false,transform};
	const source='[{"price":9007199254740993}]';
	const error=/请用 return 返回可转换为 JSON 的值/;
	await assert.rejects(run(pipelineScript(spec,false,1,true),'[[0,null,{"price":9007199254740993}]]'),error);
	await assert.rejects(processJson(new WebAssembly.Instance(wasm),new Blob([source]),spec,run),error);
});
