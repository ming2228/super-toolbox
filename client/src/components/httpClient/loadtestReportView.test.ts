import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	parseErrorSamples,
	reportListMetrics,
	stepNameById
} from "./loadtestReportView.ts";
import type {HttpLoadtestReport} from "../../http/httpClient.ts";

function report(partial: Partial<HttpLoadtestReport>): HttpLoadtestReport {
	return {
		id: "r1",
		loadtestId: "lt1",
		createdAt: 1,
		finishedAt: 2,
		status: "finished",
		environmentName: "dev",
		configSnapshot: {vuTarget: 10, durationSeconds: 30, steps: [{id: "s1", name: "ping"}]},
		summary: {completed: 100, cumulativeQps: 12.5, p95: 80, errorRate: 0.115},
		series: [],
		samples: [],
		...partial
	};
}

describe("loadtestReportView", () => {
	it("reads list metrics from config snapshot and cumulative QPS", () => {
		const row = reportListMetrics(report({}));
		assert.equal(row.statusLabel, "已结束");
		assert.equal(row.vu, 10);
		assert.equal(row.durationSeconds, 30);
		assert.equal(row.completed, 100);
		assert.equal(row.qps, 12.5);
		assert.equal(row.p95, 80);
		assert.equal(row.errorRate, 0.115);
	});

	it("uses — inputs (nulls) when snapshot fields are missing", () => {
		const row = reportListMetrics(
			report({
				status: "setup_failed",
				configSnapshot: {},
				summary: {}
			})
		);
		assert.equal(row.statusLabel, "启动失败");
		assert.equal(row.vu, null);
		assert.equal(row.durationSeconds, null);
		assert.equal(row.completed, null);
		assert.equal(row.qps, null);
	});

	it("parses new sample objects and old nested strings", () => {
		const neu = parseErrorSamples([
			{stepId: "s1", kind: "timeout", status: 0, durationMs: 8000, message: "aborted"}
		]);
		assert.equal(neu[0]!.status, 0);
		assert.equal(neu[0]!.durationMs, 8000);
		const old = parseErrorSamples({s1: {connect: ["econnrefused"]}});
		assert.equal(old[0]!.stepId, "s1");
		assert.equal(old[0]!.kind, "connect");
		assert.equal(old[0]!.message, "econnrefused");
		assert.equal(old[0]!.status, null);
		assert.equal(old[0]!.durationMs, null);
	});

	it("maps step id to name from config snapshot", () => {
		assert.equal(stepNameById({steps: [{id: "s1", name: "ping"}]}).s1, "ping");
		assert.deepEqual(stepNameById(null), {});
	});
});
