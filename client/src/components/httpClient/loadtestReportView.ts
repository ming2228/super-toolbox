import type {
	HttpLoadtestReport,
	LoadtestReportStatus,
	LoadtestSnapshot
} from "../../http/httpClient.ts";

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
