import {test} from "node:test";
import assert from "node:assert/strict";
import {LuaFactory} from "wasmoon";
import {runLua} from "./luaRuntime.ts";
import {pipelineScript} from "../../utils/jsonPipelineScript.ts";
import {sampleScript} from "../../utils/jsonSampleScript.ts";

const vm = new LuaFactory();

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
