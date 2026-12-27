import {test} from "node:test";
import assert from "node:assert/strict";
import {quickScript} from "./quickScript.ts";

test("transforms JSON without evaluating input or exposing Worker APIs", async () => {
	const logs: string[] = [];
	const input = '{"name":"中文","__proto__":{"id":1}}';
	const result = await quickScript("javascript", `
		console.log(data.name, {count: 1});
		return [data, typeof fetch, typeof postMessage, typeof process, typeof importScripts];
	`, input, logs);
	assert.deepEqual(JSON.parse(result), [JSON.parse(input), ...Array(4).fill("undefined")]);
	assert.deepEqual(logs, ['中文 {"count":1}']);
});

test("supports TS function bodies and maps diagnostics and runtime errors to editor lines", async () => {
	const code = "interface Row { id: number }\n\nconst row: Row = data;\n";
	assert.equal(await quickScript("typescript", code + "return row.id;", '{"id":1}', []), "1");
	await assert.rejects(quickScript("typescript", code + 'throw Error("oops");', "{}", []), {line:4, message:/oops/});
	await assert.rejects(quickScript("typescript", code + "const n: = 2;", "{}", []), {line:4});
});

test("retains bounded logs on error and isolates subsequent runs", async () => {
	const logs: string[] = [];
	const code = 'globalThis.test = true;\nfor(let i=0;i<150;i++) console.warn("a".repeat(2000));\nthrow Error("stop");';
	await assert.rejects(quickScript("javascript", code, "{}", logs), {line:3, message:/stop/});
	assert.ok(logs.length > 0 && logs.length <= 100 && logs.every(line => line.length <= 1000));
	assert.equal(await quickScript("javascript", "return !!globalThis.test;", "{}", []), "false");
	await assert.rejects(quickScript("javascript", "\nconst bad = ;", "{}", []), {line:2});
});

test("rejects missing, asynchronous and circular results", async () => {
	for (const code of ["data.x = 1;", "return Promise.resolve(data);", "data.self = data; return data;"]) {
		await assert.rejects(quickScript("javascript", code, "{}", []));
	}
});

test("interrupts a nonterminating script", async () => {
	await assert.rejects(quickScript("javascript", "while(true) {}", "null", []), /超时/);
});

test("rejects already rounded or non-finite Number results", async () => {
	for (const code of ["return [9007199254740993]", "return [1e400]"]) {
		await assert.rejects(quickScript("javascript", code, "{}", []), /安全范围/);
	}
});

test("JS and TS handle exact input, explicit parse/stringify and decimal math inside QuickJS", async () => {
	const input = '{"id":9007199254740993,"price":0.12345678901234567891,"count":12}';
	for (const language of ["javascript", "typescript"] as const) {
		const logs: string[] = [];
		const result = await quickScript(language, `
			console.log(data);
			const copy = JSON.parse(JSON.stringify(data));
			return [typeof copy.id, typeof copy.count, Decimal.isDecimal(copy.price),
				copy.id + 1n, copy.price, decimal("0.1").plus("0.2"), decimal("12").times(3)];
		`, input, logs);
		assert.equal(result,'["bigint","number",true,9007199254740994,0.12345678901234567891,0.3,36]');
		assert.deepEqual(logs,[input]);
	}
	assert.match(await quickScript("javascript","return data", "[1e400]",[]), /^\[1e\+?400\]$/);
});

test("precision installation is scoped to one sandbox", async () => {
	const hostParse = JSON.parse;
	const hostStringify = JSON.stringify;
	const code = 'JSON.stringify = () => "bad"; globalThis.decimal = null; return data;';
	const input = '{"order":"示例","id":9007199254740993}';
	assert.equal(await quickScript("javascript",code,input,[]),input);
	assert.equal(await quickScript("javascript", 'return decimal("0.12").times(2)',"{}",[]), "0.24");
	assert.equal(JSON.parse,hostParse);
	assert.equal(JSON.stringify,hostStringify);
});

test("worker accepts unsafe integer input for both QuickJS languages", async () => {
	type Result = {result?: string; error?: string};
	let output: Result = {};
	const worker = {postMessage(data:Result) { output = data; }, onmessage: undefined as unknown as (e:unknown) => Promise<void>};
	const previous = Object.getOwnPropertyDescriptor(globalThis, "self");
	try {
		Object.defineProperty(globalThis, "self", {configurable:true, value:worker});
		await import("./script.worker.ts");
		for (const language of ["javascript", "typescript"]) {
			await worker.onmessage({data:{language, code:"return data + 1n", source:"9007199254740993"}});
			assert.equal(output.result, "9007199254740994");
		}
	} finally {
		if (previous) Object.defineProperty(globalThis, "self", previous);
		else Reflect.deleteProperty(globalThis, "self");
	}
});

test("JS and TS validate Decimal inputs and return clone values as JSON numbers", async () => {
	for (const language of ["javascript", "typescript"] as const) {
		for (const expression of ["decimal('1').plus(9007199254740993)", "new Decimal('1e-9000000000000001')",
			"new (decimal(1).constructor)(9007199254740993)", "Decimal.clone({minE:-3})(1).constructor('1e-5')",
			"decimal('9007199254740992').eq(9007199254740993)", "decimal(1).lessThan(9007199254740993)",
			"Decimal.clone({minE:-3}).sum('0.0011','-0.001')", "Decimal.clone({minE:-3}).pow('0.001',2)",
			"Decimal.sum(1, '1e-9000000000000001')", "Decimal.clone().min(1, '1e-9000000000000001')"]) {
			await assert.rejects(quickScript(language, "return " + expression, "null", []), /范围/);
		}
		const code = 'const D = Decimal.clone({precision: 4}); return [new D("9007199254740993"), D.div(1, 3)];';
		assert.equal(await quickScript(language, code, "null", []), "[9007199254740993,0.3333]");
	}
});
