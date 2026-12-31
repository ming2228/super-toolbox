import {test} from "node:test";
import assert from "node:assert/strict";
import {LuaFactory} from "wasmoon";
import {runLua} from "./luaRuntime.ts";
import {pipelineScript} from "../../utils/jsonPipelineScript.ts";
import {sampleScript} from "../../utils/jsonSampleScript.ts";

const vm = new LuaFactory();

test("Lua exposes only the three time functions, with UTC and local time support", async () => {
	const code = `
		local names = {}
		for k in pairs(os) do table.insert(names, k) end
		table.sort(names)
		local t = os.time({year=2026, month=1, day=15, hour=12, min=30, sec=1})
		return {names, os.date("!%Y-%m-%d %H:%M:%S", data), os.date("!%Y", 4102444800),
			os.date("%Y-%m-%d %H:%M:%S", t), os.difftime(t, t + 90), type(os.time()), type(os.date())}
	`;
	assert.deepEqual(JSON.parse(await runLua(vm, code, "0", [])), [
		["date", "difftime", "time"], "1970-01-01 00:00:00", "2100", "2026-01-15 12:30:01", -90, "number", "string"
	]);
});

test("Lua rejects oversized or NUL-containing date formats", async () => {
	for (const format of ["!".padEnd(257,"x"), "!%Y\0%m"]) {
		await assert.rejects(runLua(vm, "return os.date(data, 0)", JSON.stringify(format), []), /日期格式/);
	}
});

test("Lua exact numbers compare safely with null in either order", async () => {
	const input = '{"id":9007199254740993,"value":0.1234567890123456789,"missing":null}';
	const code = "return {data.id ~= null, null == data.value, data.missing == null, data.id == decimal('9007199254740993')}";
	assert.equal(await runLua(vm, code, input, []), "[true,false,true,true]");
});

test("Lua keeps nested JSON numbers, null and strings distinct", async () => {
	const raw = '[9007199254740993,-9223372036854775809,0.1234567890123456789,0.1,1e400,1e-400,"1e400",null,[],{}]';
	assert.equal(await runLua(vm, "return data", raw, []), raw);
});

test("Lua decimal bridge supports exact math, comparison, formatting and logging", async () => {
	const logs:string[] = [];
	const code = `
		print(data.id, data.amount)
		local d = decimal("0.1"):plus("0.2")
		return {data.id+1, data.amount:minus("0.1"), d, d:times(4):div("3"),
			d:toFixed(2), d:eq("0.3"), d:gt("0.1"), d:lt("0.2"), data.id:plus(1),
			data.id - 1, 2 * d, 1 + d, -d, data.amount < 1}
	`;
	const result = await runLua(vm, code, '{"id":9007199254740993,"amount":0.1234567890123456789}', logs);
	assert.equal(result, '[9007199254740994,0.0234567890123456789,0.3,0.4,"0.30",true,true,false,9007199254740994,9007199254740992,0.6,1.3,-0.3,true]');
	assert.deepEqual(logs, ["9007199254740993 0.1234567890123456789"]);
});

test("Lua rejects embedded NULs before decimal strings cross the Wasmoon bridge", async () => {
	for (const op of ["decimal(data)", "decimal(1):plus(data)", "data + decimal(1)"]) {
		await assert.rejects(runLua(vm, "return " + op, '"12\\u000034"', []), /不能包含 NUL/);
	}
});

test("Lua validates the range of decimal operands on both sides", async () => {
	for (const op of [
		'decimal("1e-9000000000000000"):div(10)',
		'decimal(0):eq("1e-999999999999999999")',
		'decimal(1):div("1e999999999999999999")',
		'decimal(1):plus("1e-999999999999999999")',
		'decimal(1):toFixed("1e-999999999999999999")',
		'decimal("1e-999999999999999999")'
	]) {
		await assert.rejects(runLua(vm, "return " + op, "null", []), /超出 Decimal 范围/);
	}
	assert.equal(await runLua(vm, 'return decimal(0):eq("0e-999999999999999999")', "null", []), "true");
});

test("Lua rejects invalid or non-finite results without disabling the sandbox", async () => {
	for (const op of ['decimal("x")','decimal("1"):div(0)','decimal(1):toFixed(20000)','1e31','1/0']) {
		await assert.rejects(runLua(vm, "return " + op, "null", []));
	}
	assert.equal(await runLua(vm, "return {type(calculate), type(exact), type(floatText), data.a+2}", '{"a":1}', []),
		'["nil","nil","nil",3]');
});

test("Lua tryParseJson preserves precision and distinguishes parse failure from JSON null in preview and full runs", async () => {
	const raw = '[9007199254740993,0.1234567890123456789,null,false,[],{}]';
	const rows = [raw, 'null', 'false', 'bad', '1\x00bad', 3, null, undefined];
	const input = JSON.stringify(rows.map((properties,i)=>[i,null,{properties}]));
	for(const fallback of ["null","nil"]) {
		const spec = {lang:"lua" as const, filter:"", sort:"", desc:false, transform:`
			local ok, parsed = tryParseJson(item.properties)
			if ok then item.properties = parsed else item.properties = ${fallback} end
			return item`};
		const output = [`{"properties":${raw}}`, '{"properties":null}', '{"properties":false}',
			...rows.slice(3).map(()=>fallback==="nil"?"{}":'{"properties":null}')];
		assert.equal(await runLua(vm,pipelineScript(spec,false,rows.length,true), input, []), "[" + output.join(",") + "]");
		assert.equal(await runLua(vm,sampleScript(spec,"transform",false,rows.length,100,10000), input, []),
			"[" + output.map(value=>"[true,"+value+"]").join(",") + "]");
	}
});

test("Lua JSON helpers keep host functions private and preview propagates resource failures", async () => {
	assert.equal(await runLua(vm, "return {type(jsonLiteral),type(load),type(pcall)}", "null", []), '["nil","nil","nil"]');
	for(const properties of ["[".repeat(129)+"]".repeat(129), "["+"1,".repeat(65535)+"1]"]) {
		const spec = {lang:"lua" as const, filter:"", sort:"", desc:false, transform:"return tryParseJson(item.properties)"};
		await assert.rejects(runLua(vm,sampleScript(spec,"transform",false,1,100,10000),
			JSON.stringify([[0,null,{properties}]]), []), /复杂度限制/);
	}
	await assert.rejects(runLua(vm,'while true do tryParseJson("!") end', "null", []), /超时/);
});

test("stringifyJson produces deterministic compact JSON while preserving exact values", async () => {
	const input = '{"茶":[null,false,{},[],9007199254740993,0.1234567890123456789],"b":"a b","a":0}';
	const expected = '{"a":0,"b":"a b","茶":[null,false,{},[],9007199254740993,0.1234567890123456789]}';
	assert.equal(JSON.parse(await runLua(vm, "return stringifyJson(data)", input, [])),expected);
	const controls = Array.from({length:32},(_,i)=>String.fromCharCode(i)).join("")+'"\\/ 💚';
	const keys = ["a","a\0a","a\0z","b","茶","💚"];
	const ordered = Object.fromEntries(keys.map(key=>[key,controls]));
	assert.equal(JSON.parse(await runLua(vm, "return stringifyJson(data)",JSON.stringify(ordered),[])),JSON.stringify(ordered));
	assert.equal(await runLua(vm, 'return "\\n"', "null", []),'"\\u000a"');
});

test("stringifyJson round trip matches preview and full transform",async()=>{
	const properties='[{ "z":"tea with milk", "a": 1 }]';
	const input=JSON.stringify([[0,null,{properties}],[1,null,{properties:"!"}]]);
	const spec={lang:"lua" as const, filter:"",sort:"",desc:false,transform:`
		local ok, parsed = tryParseJson(item.properties)
		if ok then item.propertiesCopy = stringifyJson(parsed) end
		return item`};
	const expected=[{properties,propertiesCopy:'[{"a":1,"z":"tea with milk"}]'},{properties:"!"}];
	assert.deepEqual(JSON.parse(await runLua(vm,pipelineScript(spec,false,2,true),input,[])),expected);
	assert.deepEqual(JSON.parse(await runLua(vm,sampleScript(spec,"transform",false,2,100,10000),input,[])),
		expected.map(row=>[true,row]));
});

test("stringifyJson rejects cycles, excessive depth and invalid arrays",async()=>{
	await assert.rejects(runLua(vm,"local a={} a.a=a return stringifyJson(a)","null",[]),/循环引用/);
	await assert.rejects(runLua(vm,"return stringifyJson({[2]=1})","null",[]),/连续/);
	await assert.rejects(runLua(vm,"local a={} for i=1,128 do a={a} end return stringifyJson(a)","null",[]),/复杂度限制/);
});
