import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {generatedContentTypeHeader, impliedContentType} from "./impliedContentType.ts";

describe("impliedContentType", () => {
	it("maps json and urlencoded body modes", () => {
		assert.equal(impliedContentType("json"), "application/json");
		assert.equal(impliedContentType("urlencoded"), "application/x-www-form-urlencoded");
		assert.equal(impliedContentType("none"), null);
		assert.equal(impliedContentType("raw"), null);
		assert.equal(impliedContentType("multipart"), null);
	});

	it("shows auto Content-Type when headers do not already set one", () => {
		assert.deepEqual(generatedContentTypeHeader("json", []), [
			{key: "Content-Type", value: "application/json"}
		]);
		assert.deepEqual(
			generatedContentTypeHeader("urlencoded", [{key: "Accept", value: "*/*", enabled: true}]),
			[{key: "Content-Type", value: "application/x-www-form-urlencoded"}]
		);
	});

	it("hides auto Content-Type when an enabled header already sets it", () => {
		assert.deepEqual(
			generatedContentTypeHeader("json", [
				{key: "content-type", value: "text/plain", enabled: true}
			]),
			[]
		);
		assert.deepEqual(generatedContentTypeHeader("none", []), []);
	});

	it("still shows auto Content-Type if the user row is disabled", () => {
		assert.deepEqual(
			generatedContentTypeHeader("json", [
				{key: "Content-Type", value: "text/plain", enabled: false}
			]),
			[{key: "Content-Type", value: "application/json"}]
		);
	});
});
