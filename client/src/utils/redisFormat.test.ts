import assert from "node:assert/strict";
import {test} from "node:test";
import {formatStringView, formatJsonPreview, hexToText, isByteHex, textToHex} from "./redisFormat.ts";

test("Redis previews are bounded and oversized editable views retain the original", () => {
	const raw = "[".repeat(10000) + "0" + "]".repeat(10000);
	assert.equal(formatJsonPreview(raw, 5), "[\n  [\n…(已截断预览)");
	assert.equal(formatStringView(raw, "json-pretty"), raw);
});

test("Hex values are byte-aligned and cannot be decoded with replacement characters", () => {
	for (const bad of ["1", "zz", "aa\n", "-1"]) {
		assert.equal(isByteHex(bad), false);
		assert.throws(() => hexToText(bad));
	}
	assert.equal(isByteHex("00ff"), true);
	assert.throws(() => hexToText("00ff"));
	for (const text of ["", "abc\0中文", "\uFEFFa"]) {
		assert.equal(hexToText(textToHex(text)), text);
	}
});

test("Redis JSON views preserve numeric literals when saving", () => {
	const raw = '{"id":9007199254740993,"v":1e400}';
	const formatted = formatStringView(raw, "json-pretty");
	assert.equal(formatJsonPreview(raw), formatted);
	assert.equal(formatStringView(formatted, "json-compact"), raw);
});
