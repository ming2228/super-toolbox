export type LoadtestErrorKind =
	| "connect"
	| "timeout"
	| "http_4xx"
	| "http_5xx"
	| "assertion";

export type LoadtestErrorKinds = Record<LoadtestErrorKind, number>;

export function emptyErrorKinds(): LoadtestErrorKinds {
	return {connect: 0, timeout: 0, http_4xx: 0, http_5xx: 0, assertion: 0};
}

export type LoadtestErrorSample = {
	stepId: string;
	kind: LoadtestErrorKind;
	status: number;
	durationMs: number;
	message: string;
};

const SAMPLE_MESSAGE_CAP = 2048;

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
	private minMs: number | null = null;
	private maxMs: number | null = null;
	private sumMs = 0;

	record(ms: number): void {
		this.values.push(ms);
		this.sumMs += ms;
		if (this.minMs === null || ms < this.minMs) this.minMs = ms;
		if (this.maxMs === null || ms > this.maxMs) this.maxMs = ms;
	}

	count(): number {
		return this.values.length;
	}

	min(): number | null {
		if (this.count() === 0) return null;
		return this.minMs;
	}

	avg(): number | null {
		if (this.count() === 0) return null;
		return this.sumMs / this.count();
	}

	max(): number | null {
		if (this.count() === 0) return null;
		return this.maxMs;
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
	p95: number | null;
	errorRate: number | null;
};

type StepState = {
	completed: number;
	failed: number;
	latency: LatencyHistogram;
	bucketCompletions: Map<number, number>;
	errorKinds: LoadtestErrorKinds;
	statusCounts: Record<string, number>;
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
	private errorKinds = emptyErrorKinds();
	private bucketCompletions = new Map<number, number>();
	private bucketFailed = new Map<number, number>();
	private bucketLatencies = new Map<number, number[]>();
	private samples: LoadtestErrorSample[] = [];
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
					errorKinds: emptyErrorKinds(),
					statusCounts: {},
				} satisfies StepState,
			]),
		);
	}

	pushSample(sample: LoadtestErrorSample): void {
		const same = this.samples.filter(
			(s) => s.stepId === sample.stepId && s.kind === sample.kind,
		);
		if (same.length >= 5) return;
		const message =
			sample.message.length <= SAMPLE_MESSAGE_CAP
				? sample.message
				: sample.message.slice(0, SAMPLE_MESSAGE_CAP);
		this.samples.push({...sample, message});
	}

	getSamples(): LoadtestErrorSample[] {
		return [...this.samples];
	}

	recordMain(
		stepId: string,
		durationMs: number,
		error: LoadtestErrorKind | null,
		status: number,
	): void {
		this.completed++;
		const isFailed = error !== null;
		if (isFailed) {
			this.failed++;
			this.errorKinds[error]++;
		}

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
			const latencies = this.bucketLatencies.get(bucket) ?? [];
			latencies.push(durationMs);
			this.bucketLatencies.set(bucket, latencies);
		}

		const step = this.steps[stepId];
		if (step) {
			step.completed++;
			if (isFailed) {
				step.failed++;
				step.errorKinds[error]++;
			}
			step.latency.record(durationMs);
			step.statusCounts[key] = (step.statusCounts[key] ?? 0) + 1;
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

	private seriesPointForBucket(
		bucket: number,
		activeVus: number,
	): SeriesPoint {
		const completed = this.bucketCompletions.get(bucket) ?? 0;
		const failed = this.bucketFailed.get(bucket) ?? 0;
		const latencies = this.bucketLatencies.get(bucket) ?? [];
		const h = new LatencyHistogram();
		for (const ms of latencies) h.record(ms);
		const p95 = h.percentile(95);
		this.bucketLatencies.delete(bucket);
		const errorRate =
			completed === 0 ? null : failed / completed;
		return {
			t: this.startMs! + bucket * 1000,
			completed,
			failed,
			activeVus,
			p95,
			errorRate,
		};
	}

	tick(now: number, activeVus: number): LoadtestSnapshot {
		if (this.startMs === null) this.startMs = now;
		this.lastNow = now;
		const elapsedMs = now - this.startMs;

		const currentBucket = Math.floor(elapsedMs / 1000);
		while (this.lastSeriesBucket < currentBucket - 1) {
			this.lastSeriesBucket++;
			this.series.push(
				this.seriesPointForBucket(this.lastSeriesBucket, activeVus),
			);
		}

		const stepSnapshots: LoadtestSnapshot["steps"] = {};
		for (const [id, step] of Object.entries(this.steps)) {
			stepSnapshots[id] = {
				completed: step.completed,
				failed: step.failed,
				min: step.latency.min(),
				avg: step.latency.avg(),
				max: step.latency.max(),
				p50: step.latency.percentile(50),
				p95: step.latency.percentile(95),
				p99: step.latency.percentile(99),
				errorKinds: {...step.errorKinds},
				statusCounts: {...step.statusCounts},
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
			min: this.mainLatency.min(),
			avg: this.mainLatency.avg(),
			max: this.mainLatency.max(),
			p50: this.mainLatency.percentile(50),
			p95: this.mainLatency.percentile(95),
			p99: this.mainLatency.percentile(99),
			errorKinds: {...this.errorKinds},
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
	min: number | null;
	avg: number | null;
	max: number | null;
	p50: number | null;
	p95: number | null;
	p99: number | null;
	errorKinds: LoadtestErrorKinds;
	statusCounts: Record<string, number>;
	steps: Record<
		string,
		{
			completed: number;
			failed: number;
			min: number | null;
			avg: number | null;
			max: number | null;
			p50: number | null;
			p95: number | null;
			p99: number | null;
			errorKinds: LoadtestErrorKinds;
			statusCounts: Record<string, number>;
			instantQps: number | null;
			errorRate: number | null;
		}
	>;
	iteration: {p50: number | null; p95: number | null; p99: number | null};
	series: SeriesPoint[];
};
