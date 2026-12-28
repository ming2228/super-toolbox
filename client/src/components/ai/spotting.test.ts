import {test} from "node:test";
import assert from "node:assert/strict";
import {parseSpots} from "./spotting.ts";

const sample = "Project Report<|LOC_104|><|LOC_107|><|LOC_550|><|LOC_107|><|LOC_550|><|LOC_231|><|LOC_104|><|LOC_231|>\n" +
	"1. Sales increased by 20%.<|LOC_106|><|LOC_364|><|LOC_566|><|LOC_364|><|LOC_566|><|LOC_431|><|LOC_106|><|LOC_431|>\n" +
	"2. Delivery on Friday.<|LOC_102|><|LOC_530|><|LOC_460|><|LOC_530|><|LOC_460|><|LOC_597|><|LOC_102|><|LOC_597|>\n" +
	"测试文本<|LOC_100|><|LOC_694|><|LOC_258|><|LOC_694|><|LOC_258|><|LOC_777|><|LOC_100|><|LOC_777|></s>";

test("parses captured PaddleOCR-VL-1.8 spotting output, preserving order and punctuation", () => {
	const spots = parseSpots(sample);
	assert.deepEqual(spots.map(s => s.label), ["Project Report", "1. Sales increased by 20%.", "2. Delivery on Friday.", "测试文本"]);
	assert.deepEqual(spots[0].points, [[104,107],[550,107],[550,231],[104,231]]);
	assert.deepEqual(spots[3].points, [[100,694],[258,694],[258,777],[100,777]]);
});

test("skips plain, incomplete, invalid or zero-area lines without inventing boxes", () => {
	const line = sample.split("\n")[0];
	assert.deepEqual(parseSpots("abc\n" + line.slice(0,-1)), []);
	assert.deepEqual(parseSpots(line.replace("104","1001")), []);
	assert.deepEqual(parseSpots(line.replaceAll("104","550")), []);
	assert.equal(parseSpots("abc\n" + line + "\nxyz<|LOC_0|>").length, 1);
});
