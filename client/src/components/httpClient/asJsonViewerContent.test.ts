import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {asJsonViewerContent} from "./asJsonViewerContent.ts";

describe("asJsonViewerContent", () => {
	it("pretty-prints objects and arrays", () => {
		assert.deepEqual(asJsonViewerContent('{"a":1}'), {
			json: true,
			text: '{\n  "a": 1\n}'
		});
		assert.deepEqual(asJsonViewerContent("[1,2]"), {
			json: true,
			text: "[\n  1,\n  2\n]"
		});
	});

	it("treats empty, html, and invalid json as plain text", () => {
		assert.deepEqual(asJsonViewerContent(""), {json: false});
		assert.deepEqual(asJsonViewerContent("   "), {json: false});
		assert.deepEqual(asJsonViewerContent("<html>ok</html>"), {json: false});
		assert.deepEqual(asJsonViewerContent("{a:1}"), {json: false});
	});

	it("accepts json primitives", () => {
		assert.deepEqual(asJsonViewerContent("true"), {json: true, text: "true"});
		assert.deepEqual(asJsonViewerContent('"hi"'), {json: true, text: '"hi"'});
	});
});

it("displays exact response numbers", () => {
	assert.deepEqual(asJsonViewerContent('[9007199254740993,1e400,0.12345678901234567891]'), {
		json: true, text: "[\n  9007199254740993,\n  1e400,\n  0.12345678901234567891\n]"
	});
});
