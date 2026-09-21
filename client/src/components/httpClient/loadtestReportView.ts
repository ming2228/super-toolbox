import {BlobReader, BlobWriter, ZipWriter, configure} from "@zip.js/zip.js";
import type {
	HttpLoadtestReport,
	LoadtestReportStatus,
	LoadtestSnapshot
} from "../../http/httpClient.ts";

configure({useWebWorkers: false});

export const REPORT_STATUS_LABEL: Record<LoadtestReportStatus, string> = {
	finished: "已结束",
	stopped: "已停止",
	setup_failed: "启动失败"
};

export function asReportSummary(value: unknown): Partial<LoadtestSnapshot> | null {
	if (!value || typeof value !== "object") return null;
	return value as Partial<LoadtestSnapshot>;
}

export function fmtNum(value: number | null | undefined, digits = 2): string {
	if (value == null || Number.isNaN(value)) return "—";
	return value.toFixed(digits);
}

export function fmtPct(value: number | null | undefined): string {
	if (value == null || Number.isNaN(value)) return "—";
	return `${(value * 100).toFixed(1)}%`;
}

export function fmtMs(value: number | null | undefined): string {
	if (value == null || Number.isNaN(value)) return "—";
	return `${fmtNum(value, 1)}ms`;
}

function numOrNull(value: unknown): number | null {
	return typeof value === "number" && !Number.isNaN(value) ? value : null;
}

export type LoadtestReportListMetrics = {
	statusLabel: string;
	vu: number | null;
	durationSeconds: number | null;
	completed: number | null;
	qps: number | null;
	p95: number | null;
	errorRate: number | null;
};

export function reportListMetrics(report: HttpLoadtestReport): LoadtestReportListMetrics {
	const snap = report.configSnapshot;
	const cfg = snap && typeof snap === "object" ? (snap as {vuTarget?: unknown; durationSeconds?: unknown}) : {};
	const summary = asReportSummary(report.summary);
	const statusLabel = REPORT_STATUS_LABEL[report.status] ?? report.status;
	return {
		statusLabel,
		vu: numOrNull(cfg.vuTarget),
		durationSeconds: numOrNull(cfg.durationSeconds),
		completed: numOrNull(summary?.completed),
		qps: numOrNull(summary?.cumulativeQps),
		p95: numOrNull(summary?.p95),
		errorRate: numOrNull(summary?.errorRate)
	};
}

export function stepNameById(configSnapshot: unknown): Record<string, string> {
	if (!configSnapshot || typeof configSnapshot !== "object") return {};
	const steps = (configSnapshot as {steps?: unknown}).steps;
	if (!Array.isArray(steps)) return {};
	const out: Record<string, string> = {};
	for (const step of steps) {
		if (!step || typeof step !== "object") continue;
		const id = (step as {id?: unknown}).id;
		const name = (step as {name?: unknown}).name;
		if (typeof id === "string") out[id] = typeof name === "string" && name ? name : id;
	}
	return out;
}

export type ParsedErrorSample = {
	stepId: string;
	kind: string;
	status: number | null;
	durationMs: number | null;
	message: string;
};

export function parseErrorSamples(samples: unknown): ParsedErrorSample[] {
	if (Array.isArray(samples)) {
		return samples.flatMap((item) => {
			if (!item || typeof item !== "object") return [];
			const row = item as Record<string, unknown>;
			if (typeof row.stepId !== "string" || typeof row.kind !== "string") return [];
			return [
				{
					stepId: row.stepId,
					kind: row.kind,
					status: numOrNull(row.status),
					durationMs: numOrNull(row.durationMs),
					message: typeof row.message === "string" ? row.message : ""
				}
			];
		});
	}
	if (!samples || typeof samples !== "object") return [];
	const out: ParsedErrorSample[] = [];
	for (const [stepId, byKind] of Object.entries(samples as Record<string, unknown>)) {
		if (!byKind || typeof byKind !== "object") continue;
		for (const [kind, list] of Object.entries(byKind as Record<string, unknown>)) {
			if (!Array.isArray(list)) continue;
			for (const message of list) {
				if (typeof message !== "string") continue;
				out.push({stepId, kind, status: null, durationMs: null, message});
			}
		}
	}
	return out;
}

export const LOADTEST_REPORT_EXPORT_KIND = "node-tools.loadtest-report";
export const LOADTEST_REPORT_EXPORT_VERSION = 1;

export type LoadtestReportExport = {
	kind: typeof LOADTEST_REPORT_EXPORT_KIND;
	version: number;
	exportedAt: number;
	report: HttpLoadtestReport;
};

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

export function loadtestReportExportFilename(report: HttpLoadtestReport): string {
	const date = new Date(report.createdAt * 1000);
	const stamp = [
		date.getFullYear(),
		pad2(date.getMonth() + 1),
		pad2(date.getDate()),
		"-",
		pad2(date.getHours()),
		pad2(date.getMinutes()),
		pad2(date.getSeconds())
	].join("");
	return `loadtest-report-${stamp}-${report.id}.json`;
}

export function buildLoadtestReportExport(
	report: HttpLoadtestReport,
	exportedAt = Math.floor(Date.now() / 1000)
): LoadtestReportExport {
	return {
		kind: LOADTEST_REPORT_EXPORT_KIND,
		version: LOADTEST_REPORT_EXPORT_VERSION,
		exportedAt,
		report: {
			id: report.id,
			loadtestId: report.loadtestId,
			createdAt: report.createdAt,
			finishedAt: report.finishedAt,
			status: report.status,
			environmentName: report.environmentName,
			configSnapshot: report.configSnapshot,
			summary: report.summary,
			series: report.series,
			samples: report.samples
		}
	};
}

export function selectedLoadtestReports<T extends {id: string}>(
	reports: T[],
	selectedIds: Iterable<string>
): T[] {
	const ids = new Set(selectedIds);
	return reports.filter((row) => ids.has(row.id));
}

export function uniqueLoadtestReportExportFilenames(reports: HttpLoadtestReport[]): string[] {
	const used = new Map<string, number>();
	return reports.map((row) => {
		const base = loadtestReportExportFilename(row);
		const n = used.get(base) ?? 0;
		used.set(base, n + 1);
		if (n === 0) return base;
		return base.replace(/\.json$/, `-${n + 1}.json`);
	});
}

export function loadtestReportBatchExportFilename(
	reports: HttpLoadtestReport[],
	exportedAt = Math.floor(Date.now() / 1000)
): string {
	const date = new Date(exportedAt * 1000);
	const stamp = [
		date.getFullYear(),
		pad2(date.getMonth() + 1),
		pad2(date.getDate()),
		"-",
		pad2(date.getHours()),
		pad2(date.getMinutes()),
		pad2(date.getSeconds())
	].join("");
	return `loadtest-reports-${stamp}-${reports.length}.zip`;
}

export async function buildLoadtestReportZipBlob(
	reports: HttpLoadtestReport[],
	exportedAt = Math.floor(Date.now() / 1000)
): Promise<Blob> {
	const names = uniqueLoadtestReportExportFilenames(reports);
	const writer = new BlobWriter("application/zip");
	const zip = new ZipWriter(writer);
	try {
		for (let i = 0; i < reports.length; i++) {
			const payload = JSON.stringify(buildLoadtestReportExport(reports[i]!, exportedAt), null, 2);
			await zip.add(names[i]!, new BlobReader(new Blob([payload], {type: "application/json;charset=utf-8"})));
		}
		await zip.close();
	} catch (err) {
		try {
			await zip.close();
		} catch {
			/* ignore */
		}
		throw err;
	}
	return writer.getData();
}

function triggerDownload(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	link.click();
	URL.revokeObjectURL(url);
}

export function downloadLoadtestReportJson(report: HttpLoadtestReport): void {
	const payload = buildLoadtestReportExport(report);
	const blob = new Blob([JSON.stringify(payload, null, 2)], {type: "application/json;charset=utf-8"});
	triggerDownload(blob, loadtestReportExportFilename(report));
}

export async function downloadLoadtestReports(reports: HttpLoadtestReport[]): Promise<void> {
	if (reports.length === 0) return;
	if (reports.length === 1) {
		downloadLoadtestReportJson(reports[0]!);
		return;
	}
	const blob = await buildLoadtestReportZipBlob(reports);
	triggerDownload(blob, loadtestReportBatchExportFilename(reports));
}
