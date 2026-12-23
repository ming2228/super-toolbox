import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	assertMemoryKeysLimit,
	attachScanTreeLeafMeta,
	foldMemoryUsagePipeline,
	foldTypeTtlPipeline,
	MEMORY_KEYS_MAX
} from "../core/utils/redisKeyMeta.js";

describe("attachScanTreeLeafMeta", () => {
	it("fills type and ttl on leaves only", () => {
		const meta = new Map([["a", {keyType: "string", ttl: 12}]]);
		const nodes = attachScanTreeLeafMeta(
			[{type: "folder", name: "u"}, {type: "leaf", key: "a"}, {type: "leaf", key: "gone"}],
			meta
		);
		assert.equal(nodes[0].type, "folder");
		if (nodes[1].type === "leaf") {
			assert.equal(nodes[1].keyType, "string");
			assert.equal(nodes[1].ttl, 12);
		} else {
			assert.fail("expected leaf");
		}
		if (nodes[2].type === "leaf") {
			assert.equal(nodes[2].keyType, "none");
			assert.equal(nodes[2].ttl, -2);
		} else {
			assert.fail("expected leaf");
		}
	});
});

describe("foldTypeTtlPipeline", () => {
	it("pairs type and ttl in pipeline order", () => {
		const map = foldTypeTtlPipeline(
			["k1", "k2"],
			[
				[null, "hash"],
				[null, 30],
				[null, "none"],
				[null, -2]
			]
		);
		assert.deepEqual(map.get("k1"), {keyType: "hash", ttl: 30});
		assert.deepEqual(map.get("k2"), {keyType: "none", ttl: -2});
	});
	it("null exec result marks all none", () => {
		const map = foldTypeTtlPipeline(["k1"], null);
		assert.deepEqual(map.get("k1"), {keyType: "none", ttl: -2});
	});
});

describe("foldMemoryUsagePipeline", () => {
	it("maps bytes and treats per-key failure as null", () => {
		const items = foldMemoryUsagePipeline(
			["k1", "k2", "k3"],
			[
				[null, 128],
				[new Error("denied"), null],
				[null, "not-a-number"]
			]
		);
		assert.deepEqual(items, [
			{key: "k1", bytes: 128},
			{key: "k2", bytes: null},
			{key: "k3", bytes: null}
		]);
	});
	it("null exec result marks all bytes null", () => {
		assert.deepEqual(foldMemoryUsagePipeline(["k1", "k2"], null), [
			{key: "k1", bytes: null},
			{key: "k2", bytes: null}
		]);
	});
});

describe("assertMemoryKeysLimit", () => {
	it("rejects more than MEMORY_KEYS_MAX", () => {
		assert.equal(MEMORY_KEYS_MAX, 50);
		assert.throws(
			() => assertMemoryKeysLimit(Array.from({length: 51}, (_, i) => `k${i}`)),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		assert.doesNotThrow(() => assertMemoryKeysLimit(Array.from({length: 50}, (_, i) => `k${i}`)));
	});
});
