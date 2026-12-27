import {exactJson} from "./exactJson.ts";
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {analyzeJsonEditorContent, convertJsonEditorContent, restrictJsonViewMenu} from "./jsonEditorContent.ts";
import type {MenuItem} from "vanilla-jsoneditor-cn";

describe("JSON editor content", () => {
	it("preserves exact numeric values in the structured parser and string conversion", () => {
		const raw = '{"id":9007199254740993,"n":1e400,"a":-0,"ok":12}';
		const data = exactJson.parse(raw) as {ok:number};
		assert.equal(data.ok,12);
		assert.equal(exactJson.stringify(data),raw);
		assert.equal(convertJsonEditorContent(convertJsonEditorContent(raw, "to-string", 2), "to-json", 0),raw);
	});

	it("allows objects and arrays in structured views and offers string conversion", () => {
		for (const text of ['{"shareTitle":"礼物"}', '[1,true,{"name":"礼物"}]', '{}', '[]']) {
			assert.deepEqual(analyzeJsonEditorContent(text), {structured: true, conversion: "to-string"});
		}
	});

	it("offers parsing an encoded object or array without enabling structured views yet", () => {
		for (const text of ['"{\\"shareTitle\\":\\"礼物\\"}"', '"[1,true]"']) {
			assert.deepEqual(analyzeJsonEditorContent(text), {structured: false, conversion: "to-json"});
		}
	});

	it("keeps primitives, invalid JSON and ordinary text in text view with no conversion", () => {
		for (const text of ['42', 'true', 'false', 'null', '"hello"', '"42"', '"true"', '"null"', '', 'hello', '{', '{"a":}', '"{broken}"']) {
			assert.deepEqual(analyzeJsonEditorContent(text), {structured: false, conversion: null});
		}
	});

	it("unwraps one JSON string layer while preserving nested values and escapes", () => {
		const text = String.raw`"{\"shareTitle\":\"礼物\",\"items\":[true,42,null],\"path\":\"C:\\\\tmp\"}"`;
		assert.equal(convertJsonEditorContent(text, "to-json", 0), String.raw`{"shareTitle":"礼物","items":[true,42,null],"path":"C:\\tmp"}`);
		assert.equal(convertJsonEditorContent('"[1,true]"', "to-json", 2), '[\n  1,\n  true\n]');
	});

	it("wraps a real object or array in a JSON string and converts it back", () => {
		const encoded = convertJsonEditorContent('{\n  "title": "礼物"\n}', "to-string", 2);
		assert.equal(encoded, '"{\\"title\\":\\"礼物\\"}"');
		assert.equal(convertJsonEditorContent(encoded, "to-json", 0), '{"title":"礼物"}');
		assert.equal(convertJsonEditorContent('[1,true]', "to-string", 2), '"[1,true]"');
	});

	it("rejects converting scalars or applying a stale conversion to changed content", () => {
		for (const text of ['true', 'null', '"hello"', 'invalid', '"true"']) {
			assert.throws(() => convertJsonEditorContent(text, "to-json", 2));
			assert.throws(() => convertJsonEditorContent(text, "to-string", 2));
		}
		assert.throws(() => convertJsonEditorContent('{"a":1}', "to-json", 2));
		assert.throws(() => convertJsonEditorContent('"{\\"a\\":1}"', "to-string", 2));
	});

	it("disables only root tree/table mode buttons and preserves existing disabled controls", () => {
		const items: MenuItem[] = [
			{type: "button", text: "文本视图", className: "jse-group-button jse-first", onClick: () => {}},
			{type: "button", text: "树形视图", className: "jse-group-button", onClick: () => {}},
			{type: "button", text: "表格视图", className: "jse-group-button jse-last", onClick: () => {}},
			{type: "separator"},
			{type: "button", text: "撤销", disabled: true, onClick: () => {}}
		];
		const restricted = restrictJsonViewMenu(items, false);
		assert.deepEqual(restricted.map(item => item.type === "button" ? Boolean(item.disabled) : null), [false,true,true,null,true]);
		assert.equal(items[1].type === "button" && items[1].disabled, undefined);
		const enabled = restrictJsonViewMenu(items, true);
		assert.deepEqual(enabled.map(item => item.type === "button" ? Boolean(item.disabled) : null), [false,false,false,null,true]);
	});
});
