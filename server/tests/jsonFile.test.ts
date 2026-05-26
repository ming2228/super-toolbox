import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	formatJson,
	minifyJson,
	nextUntitledName,
	parseAndFormatJson,
	resolveUniqueFileName,
	validateJson
} from "../../client/src/utils/jsonFile.ts";

describe("parseAndFormatJson", () => {
	it("pretty-prints object", () => {
		assert.equal(parseAndFormatJson('{"a":1}'), '{\n  "a": 1\n}');
	});
	it("throws on invalid json", () => {
		assert.throws(() => parseAndFormatJson("{"), /JSON/i);
	});
});

describe("validateJson", () => {
	it("ok for valid json", () => {
		assert.deepEqual(validateJson("{}"), {ok: true});
	});
	it("error for invalid json", () => {
		const res = validateJson("{");
		assert.equal(res.ok, false);
		if (!res.ok) assert.match(res.error, /JSON|Unexpected/i);
	});
});

describe("formatJson / minifyJson", () => {
	it("format adds indentation", () => {
		assert.equal(formatJson('{"x":1}'), '{\n  "x": 1\n}');
	});
	it("minify removes whitespace", () => {
		assert.equal(minifyJson('{\n  "x": 1\n}'), '{"x":1}');
	});
});

describe("resolveUniqueFileName", () => {
	it("returns original when unique", () => {
		assert.equal(resolveUniqueFileName("a.json", ["b.json"]), "a.json");
	});
	it("appends suffix when duplicate", () => {
		assert.equal(resolveUniqueFileName("a.json", ["a.json"]), "a (1).json");
	});
});

describe("nextUntitledName", () => {
	it("starts at untitled-1", () => {
		assert.equal(nextUntitledName([]), "untitled-1.json");
	});
	it("skips existing untitled names", () => {
		assert.equal(nextUntitledName(["untitled-1.json"]), "untitled-2.json");
	});
});
