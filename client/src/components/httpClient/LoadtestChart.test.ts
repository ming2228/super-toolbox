import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {seriesToQps, polylinePoints} from "./LoadtestChart.ts";

describe("LoadtestChart helpers", () => {
	it("maps per-bucket completed counts to QPS series", () => {
		assert.deepEqual(
			seriesToQps([
				{t: 1000, completed: 10},
				{t: 2000, completed: 15}
			]),
			[10, 15]
		);
	});
	it("maps QPS values into svg polyline points", () => {
		assert.equal(polylinePoints([0, 10], 100, 50), "0,50 100,0");
	});
});
