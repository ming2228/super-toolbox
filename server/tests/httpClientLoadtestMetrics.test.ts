import {describe, it} from "node:test";
import assert from "node:assert/strict";

describe("httpClientLoadtestMetrics", () => {
	it("LatencyHistogram percentiles for 1..10 and empty null", async () => {
		const {LatencyHistogram} = await import(
			"../src/utils/httpClientLoadtestMetrics.js"
		);
		const h = new LatencyHistogram();
		for (let i = 1; i <= 10; i++) h.record(i);
		assert.equal(h.count(), 10);
		assert.equal(h.percentile(50), 5);
		assert.equal(h.percentile(90), 9);
		assert.equal(h.percentile(100), 10);

		const empty = new LatencyHistogram();
		assert.equal(empty.percentile(50), null);
		assert.equal(empty.count(), 0);
	});

	it("classifyMainError: assertion over status, 404, timeout", async () => {
		const {classifyMainError} = await import(
			"../src/utils/httpClientLoadtestMetrics.js"
		);
		assert.equal(
			classifyMainError({status: 404, assertionFailed: true}),
			"assertion",
		);
		assert.equal(classifyMainError({status: 404}), "http_4xx");
		assert.equal(classifyMainError({network: "timeout"}), "timeout");
		assert.equal(classifyMainError({network: "connect"}), "connect");
		assert.equal(classifyMainError({status: 500}), "http_5xx");
		assert.equal(classifyMainError({}), null);
	});

	it("RunMetrics tick instantQps after 1s bucket", async () => {
		const {RunMetrics} = await import(
			"../src/utils/httpClientLoadtestMetrics.js"
		);
		const stepId = "main";
		const m = new RunMetrics([stepId]);
		const t0 = 1_000_000;
		let snap = m.tick(t0, 1);
		assert.equal(snap.elapsedMs, 0);
		assert.equal(snap.instantQps, null);

		m.recordMain(stepId, 50, null, 200);
		m.recordMain(stepId, 60, null, 200);
		m.recordMain(stepId, 70, null, 200);

		snap = m.tick(t0 + 500, 1);
		assert.equal(snap.completed, 3);
		assert.equal(snap.instantQps, null);

		snap = m.tick(t0 + 1000, 1);
		assert.equal(snap.elapsedMs, 1000);
		assert.equal(snap.instantQps, 3);
		assert.equal(snap.cumulativeQps, 3);
		assert.equal(snap.errorRate, 0);

		m.recordMain(stepId, 40, "http_4xx", 404);
		snap = m.tick(t0 + 1500, 1);
		assert.equal(snap.completed, 4);
		assert.equal(snap.failed, 1);
		assert.equal(snap.errorRate, 0.25);
		assert.equal(snap.instantQps, 1);
		assert.equal(snap.steps[stepId].instantQps, 1);
	});
});
