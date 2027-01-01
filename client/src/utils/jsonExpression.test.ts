import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {parse} from "lossless-json";
import {LuaFactory} from "wasmoon";
import {runLua} from "../components/jsonEditor/luaRuntime.ts";
import {runtimes} from "../components/jsonEditor/scriptRuntimes.ts";
import {loadProgram,wasiScript} from "../components/jsonEditor/wasiScript.ts";
import {quickSession} from "../components/jsonEditor/quickScript.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";
import {processJson} from "./jsonPipelineCore.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("./json-index.wasm",import.meta.url)));
// Local calendar operations may delegate to QuickJS in DST-observing zones.
const localFallback = ["UTC","Asia/Shanghai"].includes(Intl.DateTimeFormat().resolvedOptions().timeZone) ? [] : null;
const orders = [
	{id:"0007",name:"  Tea  ",price:"12.30",qty:3,rows:[{price:125},{price:50},{price:395}]},
	{id:"SKU0022",name:" Juice ",price:"0.05",qty:0,rows:[]},
	{id:"42",name:" Coffee",price:"2.07",qty:1,rows:[{price:125}]}
];

type Options = Partial<PipelineSpec> & {lang:"javascript"|"typescript"; transform:string};

// Independently run the exact same script in QuickJS. Check observed sandbox
// rows as well as the result so a silent return to full replay fails the test.
async function check(rows:unknown[], options:Options, expectedFallback:number[]|null = []) {
	const spec = {filter:"",sort:"",desc:false,...options};
	const run = await quickSession(spec.lang);
	const inputs = rows.map((v,i) => [i,null,v]);
	let selected = inputs;
	if (spec.filter || spec.sort) {
		const script = pipelineScript(spec,false,rows.length,false);
		const pairs:[boolean,number][] = JSON.parse(await run(script,JSON.stringify(inputs),[]));
		selected = pairs.map(([keep,key],i) => ({keep,key,i})).filter(x => x.keep)
			.sort((a,b) => (spec.desc ? -1 : 1)*(a.key-b.key)).map(x => inputs[x.i]);
	}
	const expected = await run(pipelineScript(spec,false,rows.length,true),JSON.stringify(selected),[]);
	const fallback:number[] = [];
	const source = new Blob([JSON.stringify(rows)]);
	const output = await processJson(new WebAssembly.Instance(wasm),source,spec,async (code,input) => {
		for (const [i] of JSON.parse(input)) fallback.push(i);
		return run(code,input,[]);
	});
	const actual = await output.text();
	assert.deepEqual(parse(actual),parse(expected),spec.transform);
	if (expectedFallback) assert.deepEqual(fallback,expectedFallback,spec.transform);
	return actual;
}

for (const lang of ["javascript","typescript"] as const) {
	test(lang+" replays rounded powers without losing the exact integer fast path",async () => {
		await check([{x:0.3},{x:2},{x:-3}],{lang,filter:"return item.x ** 3 < 0.027",transform:"return item"},[0]);
		await check([3,2],{lang,transform:"return item ** -2"},[0,1]);
	});

	test(lang+" preserves optional access and intermediate JS types against QuickJS",async () => {
		const rows = [null,{x:null},{},{x:{a:1}}];
		await check(rows,{lang,transform:"try {return item?.x.a ?? 2} catch(e){return 3}"},[0]);
		await check(rows,{lang,transform:"try {const value=item.x;return value?.a ?? 2} catch(e){return 3}"},[0,1,2,3]);
		await check(rows,{lang,transform:"try {return item.x?.a() ?? 2} catch(e){return 3}"},[0,1,2,3]);
		await check([{x:null},{x:{a:1}},{}],{lang,transform:"try {return item.x?.a ?? 2} catch(e){return 3}"},[0,2]);
		await check([{ids:["1","2"]},{ids:[]}],{lang,transform:"return item.ids.map(x=>BigInt(x)).filter(x=>x===1n).length"},[0]);
		await check([{}, {a:null}],{lang,transform:"return Object.keys({a:item.a}).length"},[0]);
		await check([{}],{lang,transform:"return typeof [1n][0]"},[0]);
		await check([{ids:["1","2"]}],{lang,transform:"return item.ids.map(x=>BigInt(x))"});
		await check([{}],{lang,transform:"return {a:item.a,b:1n}"});
	});

	test(lang+" converts order times to Unix seconds inside try/catch",async () => {
		const transform = `try {
			item.create_time = Math.floor(new Date(item.create_time).getTime()/1000)
		} catch (_) {}
		return item`;
		await check([{create_time:"2026-12-01 00:00:07"},{create_time:"1969-12-31T23:59:59.999Z"}],
			{lang,transform},localFallback);
	});

	test(lang+" runs dayjs and exact decimal chains",async () => {
		await check([{created:"2026-12-01T00:00:07.987Z"}],
			{lang,transform:'return [dayjs(item.created).unix(),dayjs(item.created).format("YYYY-MM-DD HH:mm:ss")]'},localFallback);
		await check(orders,{lang,transform:'return decimal(item.price).times(item.qty).plus("0.01").toString()'});
		await check(orders,{lang,transform:'return new Decimal(item.price).minus("0.03").div(2)'});
	});

	test(lang+" formats order dates and divides four amounts with one decimal binding",async () => {
		const transform = `try {
			item.create_time = dayjs(item.create_time).format("YYYY-MM-DD HH:mm:ss")
		} catch(_) {}
		const d_100 = decimal(100);
		item.price = decimal(item.price).div(d_100)
		item.unit_price = decimal(item.unit_price).div(d_100)
		item.amount = decimal(item.amount).div(d_100)
		item.one_price = decimal(item.one_price).div(d_100)
		return item`;
		const row = {amount:1550,price:1550,one_price:0,unit_price:"1550",create_time:"2026-12-01 00:09:44",extra:[1,null]};
		await check([row,{...row,price:-1,amount:3000,create_time:"2026-12-02T12:34:56Z"}],{lang,transform},localFallback);
		await check([row,{...row,create_time:"invalid"}],{lang,transform},localFallback ? [1] : null);
	});

	test(lang+" formats a date and scales several amounts with plain division",async () => {
		const transform = `try {
			item.create_time = dayjs(item.create_time).format("YYYY-MM-DD HH:mm:ss")
		}catch(_){}
		const d_100 = 100;
		item.price = item.price /d_100
		item.unit_price =item.unit_price / d_100
		item.amount =item.amount / d_100
		item.one_price =item.one_price / d_100
		return item`;
		const row = {create_time:"2026-12-01 00:09:44",price:1600,unit_price:1550,amount:3100,one_price:0};
		await check([row,{...row,price:-1,unit_price:"250",amount:null}],{lang,transform},localFallback);
	});

	test(lang+" supports many writes, separate guards and dependent projections",async () => {
		const values = Object.fromEntries(Array.from({length:64},(_,i)=>["v"+i,100*i+1]));
		const changes = Object.keys(values).map(k=>"item."+k+" = item."+k+" / scale").join("\n");
		const transform = `const scale = 100;
			try { item.first = JSON.parse(item.a) } catch (e) {}
			${changes}
			try { item.last = JSON.parse(item.b) } catch {}
			item.total = item.v0 + item.v63
			return item`;
		// Invalid text is caught inline. Array coercion still needs the original engine.
		await check([{...values,a:"1",b:"2"},{...values,a:"1",b:"bad"},{...values,a:"1",b:[2]}],{lang,transform},[2]);
		await check([{price:1550}],{lang,transform:"item.price=item.price/100; item.amount=item.price*2; return {price:item.price,total:item.amount}"});
	});

	test(lang+" keeps typed pending edits and replays a failed row from the original",async () => {
		await check([{price:1200},{price:201}],{lang,transform:
			"item.price=decimal(item.price).div(100); item.copy=item.price.plus(1); item.price=item.price.times(2); item.label=item.copy.toString(); return item"});
		await check([{price:6,d:7},{price:1,d:"1e129"}],{lang,transform:
			"item.price=decimal(item.price).plus(1); item.copy=item.price.div(item.d); return item"},[1]);
	});

	test(lang+" handles recurring decimal quotients at 80 significant digits",async () => {
		await check([3,1,12,-2,"0.00000001","10000000000000000000000000000000000000"],{lang,transform:"return decimal(item).div(3).toString()"});
		await check(["1","123.456","-999999999999999999"],{lang,transform:'return decimal(item).div("170141183460469231731687303715884105727").toString()'});
	});

	test(lang+" exact comparisons, fixed rounding and decimal aggregates",async () => {
		const rows=["1.245","-1.245","0.0001","-0.001","999.999","1e-7","0","33333333333333333333"];
		await check(rows,{lang,transform:'const p=decimal(item);return [p.eq(0),p.lt("1.245"),p.gt(0),p.cmp(0),p.lte(1),p.gte(2),p.toFixed(2),p.toFixed()]'});
		await check(rows,{lang,transform:'return [Decimal.sum(item,"0.1","0.2"),Decimal.min(item,"-1"),Decimal.max(item,"1")]'});
		await check([1,2,-1],{lang,transform:'return decimal(item).div(3).toFixed(20)'});
	});

	test(lang+" serializes script-created values and preserves long integers in parsed JSON",async () => {
		const transform = 'const v = JSON.parse(item.payload); const obj = {raw:v, pair:[v,null]}; return JSON.stringify(obj)';
		const output = await check(['{"a": "a"}','["a"]','1','1.1','true','false','"aaa"','null',
			"33333333333333333333"].map(payload => ({payload})),{lang,transform});
		assert.match(output,/33333333333333333333/);
	});

	test(lang+" executes array callbacks, local functions and for-of accumulators",async () => {
		for (const transform of [
			"return item.rows.filter(x=>x.price>100).map(x=>x.price*2)",
			"return item.rows.reduce((acc,x)=>acc+x.price,0)",
			"let total=0; for(const x of item.rows){total+=x.price;} return total",
			"function total(a,b){return a*b;} return total(item.qty,index)",
			"const price=x=>x.price; return item.rows.map(price)"
		]) await check(orders,{lang,transform});
	});

	test(lang+" supports common regex and string/number functions",async () => {
		for (const transform of [
			'return /^\\d+$/.test(item.id)',
			'return item.id.replace(/\\d+/g,"#")',
			'const s=item.name.trim().toLowerCase(); return [s.slice(0,2),s.includes("e")]',
			'return [Math.round(Number(item.price)*100),parseInt(item.price,10),Array.isArray(item.rows)]',
			'return Object.keys(item).join(",")'
		]) await check(orders,{lang,transform});
	});

	test(lang+" evaluates filter, stable numeric sort and transform with original indices",async () => {
		await check([...orders,orders[0]],{lang,filter:"return item.name.trim().length > 0 && item.qty > 0",
			sort:"return Math.floor(Number(item.price))",transform:"return [index,length,item.id]"});
	});

	test(lang+" replays unsupported regular expressions without changing replacement syntax",async () => {
		await check(orders,{lang,transform:'return item.id.replace(/(\\d+)/g,"[$1]")'},[0,1,2]);
	});
}

const wasi = process.env.SUPER_TOOLBOX_WASI_DIR;
const expressions = {
	python:['return item["name"].strip().lower()', 'return len(item["text"])'],
	ruby:['return item["name"].strip().downcase()', 'return item["text"].size()'],
	lua:['return string.lower(item.name)', 'return utf8.len(item.text)'],
	php:['return strtolower(trim($item->name));', 'return strlen($item->text);']
};
for (const lang of ["python","ruby","lua","php"] as const) {
	test(lang+" string methods have language-specific length units",async () => {
		const rows = [{name:" Tea ",text:"🍵茶"},{name:"COFFEE",text:"black"}];
		for (const transform of expressions[lang]) {
			const spec = {lang,transform,filter:"",sort:"",desc:false};
			const result = await processJson(new WebAssembly.Instance(wasm),new Blob([JSON.stringify(rows)]),
				spec,async () => assert.fail("unexpected sandbox fallback: "+transform));
			const actual = JSON.parse(await result.text());
			assert.deepEqual(actual,transform===expressions[lang][0]
				? [lang==="lua"?" tea ":"tea","coffee"] : [lang==="php"?7:2,5]);
			const code = pipelineScript(spec,false,rows.length,true);
			const source = JSON.stringify(rows.map((row,i) => [i,null,row]));
			if (lang==="lua") {
				assert.deepEqual(actual,JSON.parse(await runLua(new LuaFactory(),code,source,[])));
			} else if (wasi) {
				const runtime = runtimes[lang];
				const bytes = readFileSync(join(wasi,new URL(runtime.url).pathname.split("/").at(-1)!));
				assert.equal(createHash("sha256").update(bytes).digest("hex"),runtime.hash);
				assert.deepEqual(actual,JSON.parse(await wasiScript(await loadProgram(lang),
					Uint8Array.from(bytes).buffer,code,source,[])));
			}
		}
	});
}

test("guarded parse replays malformed strings and keeps existing values",async () => {
	const values=["3.","aaa","3.12","true","false","null",'"aaa"','{"a": "a"}'];
	await check(values.map(payload=>({payload})),{
		lang:"javascript",
		transform:"try {item.parsed = JSON.parse(item.payload)} catch(_){} return item"
	},null);
});

test("composed expressions preserve precision, field names, and conditional reads",async () => {
	await check([{id:"33333333333333333333",qty:0},{id:"123",qty:2}],{
		lang:"javascript",transform:'const n=BigInt(item.id); return { ...item, next:n+1n, label:`#${item.id}`, amount:item.qty ? item.qty*10 : 0 }'
	});
	await check([true,null,1,"abc",{q:1},["a",2]].map(v=>({v})),{
		lang:"javascript",transform:"const v=item.v; return JSON.stringify(v)"
	});
});

for(const lang of ["javascript","typescript"] as const){
	test(lang+" bounded loops, return-only switches and array chains agree with QuickJS",async()=>{
		for(const transform of [
			"let s=0;for(const line of item.rows){s+=line.price;}return s",
			"let n=0;for(const x of item.rows)n++;return n",
			"let s=0;for(let i=0;i<item.rows.length;i++){s+=item.rows[i].price+i;}return s",
			"switch(item.qty){case '1':return -1;case 1:return 10;case 3:return 30;default:return 0;}",
			"return item.rows.filter((x,i)=>x.price>100).map((x,j)=>x.price+j)",
			"return item.rows.filter(x=>x.price>100).reduce((s,x,i)=>s+x.price+i,0)",
			"return item.rows.map((x,i)=>x.price+i).reduce((s,n)=>s+n,0)",
			"return item.rows.map(x=>x.price+Number(item.qty)).map((x,i)=>x+i)",
			"return item.rows.filter(x=>x.price<0).reduce((s,x)=>s+x.price,42)",
			"return true ? item.id : JSON.parse(item.name)",
		]) await check(orders,{lang,transform});
		await check(orders,{lang,transform:"let n=0;for(const x of item.rows){n++;break;}return n"},[0,1,2]);
		await check(orders,{lang,transform:"switch(item.qty){case 0:case 1:return 1;default:return 2}"},[0,1,2]);
	});
	test(lang+" fused callbacks preserve replay and exception order",async()=>{
		await check([{xs:[1,0,3],factor:"2"},{xs:[3],factor:"4"}],{lang,
			transform:"const before=item.xs.map(x=>x*Number(item.factor));item.factor=7;return [before,item.xs.map(x=>x*Number(item.factor))]"});
		await check([{xs:["2","3"]},{xs:["2","bad"]}],{lang,
			transform:"let total=0;try{for(const x of item.xs){total+=JSON.parse(x)}}catch(e){}return total"},[0,1]);
		await check([{xs:["2","bad"]},{xs:["3","4"]}],{lang,
			transform:"try{return item.xs.map(x=>JSON.parse(x)).map(x=>x+1)}catch(e){return []}"},null);
		await check([{xs:[1,2]},{xs:"ab"}],{lang,
			transform:"let n=0;for(const x of item.xs)n++;return n"},[1]);
	});
	test(lang+" exact decimal and calendar methods agree with QuickJS",async()=>{
		await check([{p:"-1.235"},{p:"0.00000001"},{p:"0"},{p:"123.00"}],{lang,
			transform:"const d=decimal(item.p);return [d.abs().toDP(2).toString(),d.decimalPlaces(),d.isInteger(),d.isZero()]"});
		await check([{ms:1609459200000},{ms:1709164800999},{ms:1777777777111}],{lang,
			transform:"const t=dayjs(item.ms);return [t.clone().toDate().getTime(),t.get('month'),t.get('date'),t.get('milliseconds')]" },localFallback);
	});
}

test("postfix increment across line terminators keeps the QuickJS syntax error",async()=>{
	const run=await quickSession("javascript");
	const source=new Blob(['[{"xs":[1,2,3]}]']);
	for(const transform of [
		"let n=0; for(let i=0;i<item.xs.length;i\n++) n+=1;return n",
		"let n=0; for(let i=0;i<item.xs.length;i/*\r\n*/++) n+=1;return n",
		"let n=0; n\n++;return n",
	]){
		await assert.rejects(processJson(new WebAssembly.Instance(wasm),source,
			{lang:"javascript",filter:"",sort:"",desc:false,transform},
			(code,input)=>run(code,input,[])),/expecting '\)'|unexpected token/);
	}
});
