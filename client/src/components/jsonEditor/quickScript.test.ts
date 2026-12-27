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

test("does not silently convert unsafe numbers to rounded JSON or null", async () => {
	for (const source of ["[9007199254740993]", "[1e400]"]) {
		await assert.rejects(quickScript("javascript", "return data", source, []), /安全范围/);
	}
});
