import {test} from "node:test";
import assert from "node:assert/strict";
import {remaining, calibrateAfter, reserveKeys} from "./redisClock.ts";
test("TTL uses absolute elapsed time and verifies expiry without a busy loop", () => {
	assert.equal(remaining(60, 500, 30500),30);
	assert.equal(remaining(60, 500, 90500),0);
	assert.deepEqual([7200,61,60,4,0].map(calibrateAfter),[60,30,5,4,1]);
});
test("duplicate key probes share only in-flight work within the same tree", () => {
	const pending = new Set<string>();
	assert.deepEqual(reserveKeys(pending,["a","b","a"]),["a","b"]);
	assert.deepEqual(reserveKeys(pending,["b","c"]),["c"]);
	pending.delete("b");
	assert.deepEqual(reserveKeys(pending,["b"]),["b"]);
});
