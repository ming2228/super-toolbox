import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {chunkKeys, formatMemoryBytes, formatRedisTtl} from "./redisMetaFormat.ts";

describe("formatRedisTtl", () => {
	it("formats sentinels and durations", () => {
		assert.equal(formatRedisTtl(-2), "过期");
		assert.equal(formatRedisTtl(-1), "永久");
		assert.equal(formatRedisTtl(9), "9s");
		assert.equal(formatRedisTtl(58 * 60), "58m");
		assert.equal(formatRedisTtl(2 * 3600), "2h");
		assert.equal(formatRedisTtl(86400), "1d");
	});
});

describe("formatMemoryBytes", () => {
	it("uses 1024 units", () => {
		assert.equal(formatMemoryBytes(512), "512 B");
		assert.equal(formatMemoryBytes(1024), "1.0 KB");
		assert.equal(formatMemoryBytes(Math.round(3.1 * 1024)), "3.1 KB");
		assert.equal(formatMemoryBytes(1024 * 1024), "1.0 MB");
	});
});

describe("chunkKeys", () => {
	it("splits into max-sized groups", () => {
		assert.deepEqual(chunkKeys(["a", "b", "c"], 2), [["a", "b"], ["c"]]);
		assert.deepEqual(chunkKeys([], 50), []);
	});
});
