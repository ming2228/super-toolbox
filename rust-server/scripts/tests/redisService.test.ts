import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {normalizeScanPattern} from "../core/utils/redisService.js";

describe("normalizeScanPattern", () => {
	it("empty becomes star", () => {
		assert.equal(normalizeScanPattern(""), "*");
		assert.equal(normalizeScanPattern("  "), "*");
	});

	it("plain text becomes contains match", () => {
		assert.equal(normalizeScanPattern("s"), "*s*");
		assert.equal(normalizeScanPattern("session"), "*session*");
	});

	it("glob patterns are unchanged", () => {
		assert.equal(normalizeScanPattern("user:*"), "user:*");
		assert.equal(normalizeScanPattern("key:?"), "key:?");
	});
});
