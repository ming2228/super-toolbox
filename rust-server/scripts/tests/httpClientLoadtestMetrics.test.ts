import {describe, it} from "node:test";
import assert from "node:assert/strict";

describe("httpClientLoadtestMetrics", () => {
	it("LatencyHistogram percentiles for 1..10 and empty null", async () => {
		const {LatencyHistogram} = await import(
			"../core/utils/httpClientLoadtestMetrics.js"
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
			"../core/utils/httpClientLoadtestMetrics.js"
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
			"../core/utils/httpClientLoadtestMetrics.js"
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
		assert.equal(snap.instantQps, 3);
		assert.equal(snap.steps[stepId].instantQps, 3);
	});

	it("LatencyHistogram min avg max and null when empty", async () => {
		const {LatencyHistogram} = await import(
			"../core/utils/httpClientLoadtestMetrics.js"
		);
		const empty = new LatencyHistogram();
		assert.equal(empty.min(), null);
		assert.equal(empty.avg(), null);
		assert.equal(empty.max(), null);
		const h = new LatencyHistogram();
		h.record(10);
		h.record(20);
		h.record(30);
		assert.equal(h.min(), 10);
		assert.equal(h.avg(), 20);
		assert.equal(h.max(), 30);
	});

	it("RunMetrics records errorKinds, min/avg/max, and structured samples", async () => {
		const {RunMetrics} = await import(
			"../core/utils/httpClientLoadtestMetrics.js"
		);
		const stepId = "s1";
		const m = new RunMetrics([stepId]);
		m.recordMain(stepId, 10, null, 200);
		m.recordMain(stepId, 30, "http_4xx", 404);
		m.recordMain(stepId, 50, "timeout", 0);
		m.pushSample({
			stepId,
			kind: "timeout",
			status: 0,
			durationMs: 50,
			message: "aborted"
		});
		const t0 = 2_000_000;
		const snap = m.tick(t0 + 10, 1);
		assert.equal(snap.min, 10);
		assert.equal(snap.max, 50);
		assert.equal(snap.avg, 30);
		assert.equal(snap.errorKinds.connect, 0);
		assert.equal(snap.errorKinds.timeout, 1);
		assert.equal(snap.errorKinds.http_4xx, 1);
		assert.equal(snap.errorKinds.http_5xx, 0);
		assert.equal(snap.errorKinds.assertion, 0);
		assert.equal(snap.steps[stepId]!.min, 10);
		assert.equal(snap.steps[stepId]!.statusCounts["404"], 1);
		assert.equal(snap.steps[stepId]!.errorKinds.http_4xx, 1);
		const samples = m.getSamples();
		assert.equal(samples.length, 1);
		assert.equal(samples[0]!.kind, "timeout");
		assert.equal(samples[0]!.status, 0);
		assert.equal(samples[0]!.durationMs, 50);
	});

	it("pushSample keeps at most 5 per stepId+kind and truncates message to 2048 chars", async () => {
		const {RunMetrics} = await import(
			"../core/utils/httpClientLoadtestMetrics.js"
		);
		const stepId = "s1";
		const m = new RunMetrics([stepId]);
		const base = {
			stepId,
			kind: "http_4xx" as const,
			status: 404,
			durationMs: 1,
		};
		for (let i = 0; i < 6; i++) {
			m.pushSample({...base, message: `m${i}`});
		}
		const samples = m.getSamples();
		assert.equal(samples.length, 5);
		assert.deepEqual(
			samples.map((s) => s.message),
			["m0", "m1", "m2", "m3", "m4"],
		);

		const long = "x".repeat(3000);
		m.pushSample({
			stepId: "other",
			kind: "timeout",
			status: 0,
			durationMs: 2,
			message: long,
		});
		const truncated = m.getSamples().find((s) => s.stepId === "other");
		assert.ok(truncated);
		assert.equal(truncated.message.length, 2048);
		assert.equal(truncated.message, "x".repeat(2048));
	});

	it("series point has that second's p95 and errorRate; empty second is null", async () => {
		const {RunMetrics} = await import(
			"../core/utils/httpClientLoadtestMetrics.js"
		);
		const stepId = "main";
		const m = new RunMetrics([stepId]);
		const t0 = 3_000_000;
		m.tick(t0, 2);
		m.recordMain(stepId, 10, null, 200);
		m.recordMain(stepId, 20, null, 200);
		m.recordMain(stepId, 100, "http_5xx", 500);
		const snap = m.tick(t0 + 1000, 2);
		const point = snap.series.find((p) => p.t === t0);
		assert.ok(point);
		assert.equal(point.completed, 3);
		assert.equal(point.failed, 1);
		assert.equal(point.p95, 100);
		assert.equal(point.errorRate, 1 / 3);
		const later = m.tick(t0 + 2000, 2);
		const idle = later.series.find((p) => p.t === t0 + 1000);
		assert.ok(idle);
		assert.equal(idle.completed, 0);
		assert.equal(idle.p95, null);
		assert.equal(idle.errorRate, null);
	});
});
