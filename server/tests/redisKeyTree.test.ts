import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {resolveDelimiter, escapeGlobSegment} from "../../client/src/utils/redisKeyTree.ts";

describe("resolveDelimiter", () => {
	it("defaults to colon when undefined", () => {
		assert.equal(resolveDelimiter(undefined), ":");
	});
	it("uses stored delimiter", () => {
		assert.equal(resolveDelimiter("/"), "/");
	});
});

describe("escapeGlobSegment", () => {
	it("escapes glob metacharacters", () => {
		assert.equal(escapeGlobSegment("a*b?c[d]"), "a\\*b\\?c\\[d\\]");
	});
});
