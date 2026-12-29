import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	buildLoadtestReportExport,
	buildLoadtestReportZipBlob,
	loadtestReportBatchExportFilename,
	loadtestReportExportFilename,
	parseErrorSamples,
	reportListMetrics,
	selectedLoadtestReports,
	stepNameById,
	uniqueLoadtestReportExportFilenames
} from "./loadtestReportView.ts";
import {BlobReader, TextWriter, ZipReader, configure} from "@zip.js/zip.js";

configure({useWebWorkers: false});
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

	it("builds a JSON export envelope with the full report", () => {
		const row = report({
			id: "360298899950276608",
			samples: [{stepId: "s1", kind: "connect", status: 0, durationMs: 12, message: "ETIMEDOUT"}],
			series: [{t: 1, completed: 10, failed: 2, activeVus: 8, p95: 90, errorRate: 0.2}]
		});
		const exported = buildLoadtestReportExport(row, 1_700_000_000);
		assert.equal(exported.kind, "super-toolbox.loadtest-report");
		assert.equal(exported.version, 1);
		assert.equal(exported.exportedAt, 1_700_000_000);
		assert.deepEqual(exported.report, row);
		assert.equal(exported.report.samples, row.samples);
		assert.match(loadtestReportExportFilename(row), /^loadtest-report-\d{8}-\d{6}-360298899950276608\.json$/);
	});

	it("keeps selected reports in table order and skips missing ids", () => {
		const a = report({id: "a"});
		const b = report({id: "b"});
		const c = report({id: "c"});
		assert.deepEqual(
			selectedLoadtestReports([a, b, c], ["c", "missing", "a"]),
			[a, c]
		);
		assert.deepEqual(selectedLoadtestReports([a, b, c], []), []);
	});

	it("disambiguates zip entry names when two reports share a filename", () => {
		const names = uniqueLoadtestReportExportFilenames([
			report({id: "same", createdAt: 1_700_000_000}),
			report({id: "same", createdAt: 1_700_000_000})
		]);
		assert.equal(names[0], loadtestReportExportFilename(report({id: "same", createdAt: 1_700_000_000})));
		assert.equal(names[1], names[0]!.replace(/\.json$/, "-2.json"));
	});

	it("packs selected reports into a zip of JSON envelopes", async () => {
		const a = report({id: "ra", createdAt: 1_700_000_000});
		const b = report({id: "rb", createdAt: 1_700_000_001});
		assert.match(loadtestReportBatchExportFilename([a, b], 1_700_000_100), /^loadtest-reports-\d{8}-\d{6}-2\.zip$/);
		const blob = await buildLoadtestReportZipBlob([a, b], 1_700_000_100);
		const zip = new ZipReader(new BlobReader(blob));
		const entries = await zip.getEntries();
		assert.equal(entries.length, 2);
		const byName = new Map(
			await Promise.all(
				entries.map(async (entry) => {
					const text = await entry.getData!(new TextWriter());
					return [entry.filename, JSON.parse(text)] as const;
				})
			)
		);
		await zip.close();
		const names = uniqueLoadtestReportExportFilenames([a, b]);
		assert.deepEqual([...byName.keys()].sort(), [...names].sort());
		assert.equal(byName.get(names[0]!)?.kind, "super-toolbox.loadtest-report");
		assert.equal(byName.get(names[0]!)?.report.id, "ra");
		assert.equal(byName.get(names[1]!)?.report.id, "rb");
		assert.equal(byName.get(names[0]!)?.exportedAt, 1_700_000_100);
	});
});
