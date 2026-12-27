import {test} from "node:test";
import assert from "node:assert/strict";
import {formatPreview} from "./previewFormat.ts";

test("indent objects, arrays and primitive results", () => {
	for (const value of [false,null,123,"hi",{},[],[{},[],{a:[true,null,"a, {b}"]}]]) {
		assert.equal(formatPreview(JSON.stringify(value)),JSON.stringify(value,null,2));
	}
});
test("preserve raw number, escape and key tokens", () => {
	const raw = String.raw`{"id":9007199254740993,"id":1e-7,"x":"a\",b\u0041"}`;
	assert.equal(formatPreview(raw).replace(/\s/g,""), raw);
});

test("format large documents and deep nesting with two spaces at every level", () => {
	const data = Array.from({length:6000}, (_, index) => ({index, value:"x, \n []"}));
	const raw = JSON.stringify(data);
	assert.ok(raw.length > 96000);
	assert.equal(formatPreview(raw),JSON.stringify(data,null,2));
	const deep = "[".repeat(85) + "true" + "]".repeat(85);
	assert.equal(formatPreview(deep),JSON.stringify(JSON.parse(deep),null,2));
});
