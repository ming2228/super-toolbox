import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {buildDbSelectOptions, hitRateText} from "./redisOverview.ts";

describe("buildDbSelectOptions", () => {
	it("keeps configured or selected DBs with unknown counts when INFO is unavailable", () => {
		const partial = {keyspaceAvailable: false, keyspace: []};
		assert.deepEqual(buildDbSelectOptions({...partial, databases: 2}, 0).map(o => o.label), ["0（—）", "1（—）"]);
		assert.deepEqual(buildDbSelectOptions({...partial, databases: null}, 5).map(o => o.label), ["0（—）", "5（—）"]);
	});
	it("lists 0..databases-1 with keyspace counts", () => {
		const opts = buildDbSelectOptions(
			{databases: 4, keyspace: [{db: 0, keys: 1234, expires: 1}, {db: 2, keys: 5, expires: 0}]},
			0
		);
		assert.deepEqual(
			opts.map((o) => [o.value, o.label]),
			[
				[0, "0（1,234）"],
				[1, "1（0）"],
				[2, "2（5）"],
				[3, "3（0）"]
			]
		);
	});

	it("when databases is null uses keyspace ∪ selected ∪ 0", () => {
		const opts = buildDbSelectOptions(
			{databases: null, keyspace: [{db: 2, keys: 1, expires: 0}]},
			5
		);
		assert.deepEqual(opts.map((o) => o.value), [0, 2, 5]);
	});
});

describe("hitRateText", () => {
	it("returns em dash when denominator is 0 or data missing", () => {
		assert.equal(hitRateText(0, 0), "—");
		assert.equal(hitRateText(null, 0), "—");
		assert.equal(hitRateText(10, null), "—");
	});
	it("returns percent", () => {
		assert.equal(hitRateText(10, 0), "100%");
		assert.equal(hitRateText(1, 1), "50%");
	});
});
