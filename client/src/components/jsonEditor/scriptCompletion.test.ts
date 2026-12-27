import assert from "node:assert/strict";
import {test} from "node:test";
import {CompletionContext} from "@codemirror/autocomplete";
import {EditorState} from "@codemirror/state";
import {javascript} from "@codemirror/lang-javascript";
import {scriptCompletion} from "./scriptCompletion.ts";
import type {Language} from "./scriptEngine.ts";

const source = JSON.stringify([{result: {name: "Alice", "a-b": true}}, {result: {年龄: 22}}]);

function suggest(code: string, language: Language = "javascript", json = source) {
	const pos = code.indexOf("|");
	const state = EditorState.create({
		doc: code.replace("|", ""),
		extensions: language === "typescript" || language === "javascript" ?
			[javascript({typescript: language === "typescript"})] : []
	});
	return scriptCompletion(language, json)(new CompletionContext(state, pos, false))
		?.options.map(item => item.label) ?? [];
}

test("callbacks infer fields from heterogeneous array elements and typed parameters", () => {
	assert.deepEqual(suggest("data.map(item=>item.result.|)"), ["name", "a-b", "年龄"]);
	assert.ok(suggest("data.filter(x=>x).map((r: any)=>r?.result.年|)", "typescript").includes("年龄"));
	assert.deepEqual(suggest("data.map(i=>i); i.|"), []);
	assert.deepEqual(suggest("data.map((i, index)=>index.|)"), []);
	assert.deepEqual(suggest("data.map(i=>i.rows.map(i=>i.|))", "javascript", '[{"rows":[{"id":1}]}]'), ["id"]);
});

test("array indexes and built-in method completion", () => {
	assert.ok(suggest("data.|").includes("map"));
	assert.ok(suggest("data[0].result.name.|").includes("trim"));
	assert.ok(suggest("JSON.|", "javascript", "invalid").includes("stringify"));
	assert.deepEqual(suggest("data.|", "javascript", "invalid"), []);
	assert.deepEqual(suggest("// data.|"), []);
});

test("other languages expose input variables and keywords", () => {
	for (const language of ["php", "lua", "ruby", "python"] as const) {
		const labels = suggest("ret|", language);
		assert.ok(labels.includes("return"));
		assert.ok(labels.includes(language === "php" ? "$data" : "data"));
	}
});

test("precision APIs appear in JavaScript and TypeScript", () => {
	for (const language of ["javascript", "typescript"] as const) {
		assert.ok(suggest("dec|", language).includes("decimal"));
		assert.ok(suggest("Decimal.|", language).includes("isDecimal"));
		assert.ok(suggest('decimal("0.1").|', language).includes("plus"));
	}
	assert.ok(!suggest("Dec|", "lua").includes("Decimal"));
});

test("each runtime suggests the APIs shown in its dependency list", () => {
	assert.ok(suggest('decimal("1"):|', "lua").includes("plus"));
	assert.ok(suggest('decimal("1"):plus("2"):|', "lua").includes("times"));
	assert.ok(suggest('math.|', "lua").includes("floor"));
	assert.ok(suggest("decimal($data->price)->ad|", "php").includes("add"));
	assert.ok(suggest("decimal('1')->sub(1)->|", "php").includes("mul"));
	assert.ok(suggest("json_de|", "php").includes("json_decode_exact"));
	assert.ok(suggest("Decimal('1').|", "python").includes("quantize"));
	assert.ok(suggest("json.|", "python").includes("loads"));
	assert.ok(suggest("BigDecimal('1').|", "ruby").includes("round"));
	assert.ok(suggest("JSON.|", "ruby").includes("generate"));
	assert.ok(!suggest("JSON.|", "ruby").includes("stringify"));
	assert.ok(suggest("decimal('1').plus('2').|").includes("div"));
	assert.deepEqual(suggest("data.JSON.|", "javascript", '{"JSON":{"custom":true}}'),["custom"]);
});
