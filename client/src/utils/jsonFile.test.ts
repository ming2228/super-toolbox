import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {previewJsonWhitespace} from "./jsonWhitespace.ts";
import {
	formatJson,
	minifyJson,
	nextUntitledName,
	parseAndFormatJson,
	parseImportJson,
	resolveUniqueFileName,
	validateJson
} from "./jsonFile.ts";

describe("parseAndFormatJson", () => {
	it("streams long strings and preserves escaped delimiters and exact numbers", () => {
		const raw = '{"id":9007199254740993,"text":' + JSON.stringify('a"\\,[]'+"x".repeat(8*1024*1024)) + '}';
		const pretty = parseAndFormatJson(raw);
		assert.equal(minifyJson(pretty),raw);
		assert.deepEqual(previewJsonWhitespace(raw,200000),{
			text:pretty.slice(0,200000)+"\n…(已截断预览)",truncated:true
		});
	});
	it("rejects excessive indentation without limiting compact nesting", () => {
		const raw = "[".repeat(15000) + "0" + "]".repeat(15000);
		assert.throws(() => parseAndFormatJson(raw), /缩进后内容过大/);
		assert.equal(minifyJson(raw), raw);
		assert.deepEqual(previewJsonWhitespace(raw, 7), {text:"[\n  [\n \n…(已截断预览)", truncated:true});
	});
	it("returns the exact formatted prefix even inside indentation or a token", () => {
		const raw = '{"id":9007199254740993,"a":[true,null]}';
		const pretty = parseAndFormatJson(raw);
		for (let n = 0; n <= pretty.length; n++) {
			const truncated = n < pretty.length;
			assert.deepEqual(previewJsonWhitespace(raw,n), {
				text: pretty.slice(0,n) + (truncated ? "\n…(已截断预览)" : ""), truncated
			});
		}
	});
	it("pretty-prints object", () => {
		assert.equal(parseAndFormatJson('{"a":1}'), '{\n  "a": 1\n}');
	});
	it("throws on invalid json", () => {
		assert.throws(() => parseAndFormatJson("{"), /JSON/i);
	});
});

it("imports, formats and minifies exact numeric tokens and escaped strings", async () => {
	const source = '{"id":9007199254740993,"amount":1.234567890123456789,"items":[-0,1e400,"123 45"]}';
	const formatted = await parseImportJson(source);
	assert.equal(minifyJson(formatted), source);
	assert.equal(minifyJson(formatJson(source, 4)), source);
	assert.match(formatJson(source, 4), /\n    "id": 9007199254740993/);
});

it("preserves exact IDs in the large document import worker", async () => {
	const raw = '{"id":9007199254740993,"text":"' + "x".repeat(100000) + '"}';
	let output: {ok:boolean; content:string} | undefined;
	const worker = {postMessage(data:typeof output) { output = data; }, onmessage: undefined as unknown as (e:unknown) => void};
	const previous = Object.getOwnPropertyDescriptor(globalThis,"self");
	try {
		Object.defineProperty(globalThis,"self",{configurable:true, value:worker});
		await import("./jsonFormat.worker.ts");
		worker.onmessage({data:{mode:"import",raw}});
		assert.ok(output?.ok);
		assert.equal(minifyJson(output.content),raw);
	} finally {
		if (previous) Object.defineProperty(globalThis,"self",previous);
		else Reflect.deleteProperty(globalThis,"self");
	}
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
