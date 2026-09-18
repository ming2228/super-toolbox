import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {seriesToQps, polylinePoints} from "./LoadtestChart.ts";

describe("LoadtestChart helpers", () => {
	it("derives per-second QPS from cumulative completed counts", () => {
		assert.deepEqual(
			seriesToQps([
				{t: 0, completed: 0},
				{t: 1000, completed: 10},
				{t: 2000, completed: 25}
			]),
			[0, 10, 15]
		);
	});
	it("maps QPS values into svg polyline points", () => {
		assert.equal(polylinePoints([0, 10], 100, 50), "0,50 100,0");
	});
});
