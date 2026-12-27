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
