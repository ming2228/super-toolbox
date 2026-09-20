import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	polylinePoints,
	seriesHasNumeric,
	seriesToErrorRate,
	seriesToP95,
	seriesToQps,
	seriesToVus
} from "./LoadtestChart.tsx";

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

describe("LoadtestChart series helpers", () => {
	it("detects whether any series point has a numeric field", () => {
		const legacySeries = [{p95: undefined}, {p95: null}];
		const mixedSeries = [{p95: undefined}, {p95: 0}];
		assert.equal(seriesHasNumeric(legacySeries, "p95"), false);
		assert.equal(seriesHasNumeric(mixedSeries, "p95"), true);
	});

	it("reads p95, errorRate, and activeVus with 0 for missing", () => {
		const series = [
			{t: 1, completed: 4, failed: 1, activeVus: 3, p95: 12, errorRate: 0.25},
			{t: 2, completed: 0, failed: 0, activeVus: 3}
		];
		assert.deepEqual(seriesToP95(series), [12, 0]);
		assert.deepEqual(seriesToErrorRate(series), [0.25, 0]);
		assert.deepEqual(seriesToVus(series), [3, 3]);
	});
});
