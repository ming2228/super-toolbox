export type LoadtestErrorKind =
	| "connect"
	| "timeout"
	| "http_4xx"
	| "http_5xx"
	| "assertion";

export function classifyMainError(opts: {
	network?: "connect" | "timeout";
	status?: number;
	assertionFailed?: boolean;
}): LoadtestErrorKind | null {
	if (opts.assertionFailed) return "assertion";
	const status = opts.status;
	if (status !== undefined) {
		if (status >= 400 && status < 500) return "http_4xx";
		if (status >= 500) return "http_5xx";
	}
	if (opts.network === "connect") return "connect";
	if (opts.network === "timeout") return "timeout";
	return null;
}

export class LatencyHistogram {
	private values: number[] = [];

	record(ms: number): void {
		this.values.push(ms);
	}

	count(): number {
		return this.values.length;
	}

	percentile(p: number): number | null {
		const n = this.values.length;
		if (n === 0) return null;
		const sorted = [...this.values].sort((a, b) => a - b);
		let index = Math.ceil((p / 100) * n) - 1;
		if (index < 0) index = 0;
		if (index >= n) index = n - 1;
		return sorted[index] ?? null;
	}
}

export type SeriesPoint = {
	t: number;
	completed: number;
	failed: number;
	activeVus: number;
};

type StepState = {
	completed: number;
	failed: number;
	latency: LatencyHistogram;
	bucketCompletions: Map<number, number>;
	samples: Partial<Record<LoadtestErrorKind, string[]>>;
};

export class RunMetrics {
	private startMs: number | null = null;
	private running = true;
	private completed = 0;
	private failed = 0;
	private preErrorCount = 0;
	private mainLatency = new LatencyHistogram();
	private iterationLatency = new LatencyHistogram();
	private statusCounts: Record<string, number> = {};
	private bucketCompletions = new Map<number, number>();
	private bucketFailed = new Map<number, number>();
	private steps: Record<string, StepState>;
	private series: SeriesPoint[] = [];
	private lastSeriesBucket = -1;
	private lastNow: number | null = null;

	constructor(stepIds: string[]) {
		this.steps = Object.fromEntries(
			stepIds.map((id) => [
				id,
				{
					completed: 0,
					failed: 0,
					latency: new LatencyHistogram(),
					bucketCompletions: new Map<number, number>(),
					samples: {},
				} satisfies StepState,
			]),
		);
	}

	pushSample(
		stepId: string,
		kind: LoadtestErrorKind,
		message: string,
	): void {
		const step = this.steps[stepId];
		if (!step) return;
		const list = step.samples[kind] ?? [];
		if (list.length >= 5) return;
		list.push(message);
		step.samples[kind] = list;
	}

	getSamples(): Record<string, Partial<Record<LoadtestErrorKind, string[]>>> {
		const out: Record<string, Partial<Record<LoadtestErrorKind, string[]>>> = {};
		for (const [id, step] of Object.entries(this.steps)) {
			const samples: Partial<Record<LoadtestErrorKind, string[]>> = {};
			for (const [kind, list] of Object.entries(step.samples)) {
				samples[kind as LoadtestErrorKind] = [...list];
			}
			out[id] = samples;
		}
		return out;
	}

	recordMain(
		stepId: string,
		durationMs: number,
		error: LoadtestErrorKind | null,
		status: number,
	): void {
		this.completed++;
		const isFailed = error !== null;
		if (isFailed) this.failed++;

		this.mainLatency.record(durationMs);
		const key = String(status);
		this.statusCounts[key] = (this.statusCounts[key] ?? 0) + 1;

		const bucket =
			this.lastNow !== null
				? this.bucketIndexAt(this.lastNow)
				: this.startMs !== null
					? this.bucketIndexAt(this.startMs)
					: null;
		if (bucket !== null) {
			this.bucketCompletions.set(
				bucket,
				(this.bucketCompletions.get(bucket) ?? 0) + 1,
			);
			if (isFailed) {
				this.bucketFailed.set(
					bucket,
					(this.bucketFailed.get(bucket) ?? 0) + 1,
				);
			}
		}

		const step = this.steps[stepId];
		if (step) {
			step.completed++;
			if (isFailed) step.failed++;
			step.latency.record(durationMs);
			if (bucket !== null) {
				step.bucketCompletions.set(
					bucket,
					(step.bucketCompletions.get(bucket) ?? 0) + 1,
				);
			}
		}
	}

	recordPreError(): void {
		this.preErrorCount++;
	}

	recordIteration(durationMs: number): void {
		this.iterationLatency.record(durationMs);
	}

	private bucketIndexAt(now: number): number | null {
		if (this.startMs === null) return null;
		return Math.floor((now - this.startMs) / 1000);
	}

	private instantQpsFromMap(
		map: Map<number, number>,
		elapsedMs: number,
	): number | null {
		if (elapsedMs < 1000) return null;
		const lastWhole = Math.floor(elapsedMs / 1000) - 1;
		if (lastWhole < 0) return null;
		return map.get(lastWhole) ?? 0;
	}

	private errorRate(completed: number, failed: number): number | null {
		if (completed === 0) return null;
		return failed / completed;
	}

	tick(now: number, activeVus: number): LoadtestSnapshot {
		if (this.startMs === null) this.startMs = now;
		this.lastNow = now;
		const elapsedMs = now - this.startMs;

		const currentBucket = Math.floor(elapsedMs / 1000);
		while (this.lastSeriesBucket < currentBucket - 1) {
			this.lastSeriesBucket++;
			const t = this.startMs + this.lastSeriesBucket * 1000;
			this.series.push({
				t,
				completed: this.bucketCompletions.get(this.lastSeriesBucket) ?? 0,
				failed: this.bucketFailed.get(this.lastSeriesBucket) ?? 0,
				activeVus,
			});
		}

		const stepSnapshots: LoadtestSnapshot["steps"] = {};
		for (const [id, step] of Object.entries(this.steps)) {
			stepSnapshots[id] = {
				completed: step.completed,
				failed: step.failed,
				p50: step.latency.percentile(50),
				p95: step.latency.percentile(95),
				p99: step.latency.percentile(99),
				instantQps: this.instantQpsFromMap(
					step.bucketCompletions,
					elapsedMs,
				),
				errorRate: this.errorRate(step.completed, step.failed),
			};
		}

		return {
			running: this.running,
			elapsedMs,
			activeVus,
			completed: this.completed,
			failed: this.failed,
			preErrorCount: this.preErrorCount,
			instantQps: this.instantQpsFromMap(
				this.bucketCompletions,
				elapsedMs,
			),
			cumulativeQps:
				elapsedMs > 0 ? this.completed / (elapsedMs / 1000) : null,
			errorRate: this.errorRate(this.completed, this.failed),
			p50: this.mainLatency.percentile(50),
			p95: this.mainLatency.percentile(95),
			p99: this.mainLatency.percentile(99),
			statusCounts: {...this.statusCounts},
			steps: stepSnapshots,
			iteration: {
				p50: this.iterationLatency.percentile(50),
				p95: this.iterationLatency.percentile(95),
				p99: this.iterationLatency.percentile(99),
			},
			series: [...this.series],
		};
	}
}

export type LoadtestSnapshot = {
	running: boolean;
	loadtestId?: string;
	name?: string;
	elapsedMs: number;
	activeVus: number;
	completed: number;
	failed: number;
	preErrorCount: number;
	instantQps: number | null;
	cumulativeQps: number | null;
	errorRate: number | null;
	p50: number | null;
	p95: number | null;
	p99: number | null;
	statusCounts: Record<string, number>;
	steps: Record<
		string,
		{
			completed: number;
			failed: number;
			p50: number | null;
			p95: number | null;
			p99: number | null;
			instantQps: number | null;
			errorRate: number | null;
		}
	>;
	iteration: {p50: number | null; p95: number | null; p99: number | null};
	series: SeriesPoint[];
};
