export function seriesToQps(series: {t: number; completed: number}[]): number[] {
	return series.map((p, i) => (i === 0 ? 0 : p.completed - series[i - 1]!.completed));
}
export function polylinePoints(values: number[], width: number, height: number): string {
	if (values.length === 0) return "";
	const max = Math.max(1, ...values);
	const last = Math.max(values.length - 1, 1);
	return values
		.map((v, i) => `${(i / last) * width},${height - (v / max) * height}`)
		.join(" ");
}

export function LoadtestChart({series}: {series: {t: number; completed: number}[]}) {
	const points = polylinePoints(seriesToQps(series), 480, 160);
	return (
		<svg width={480} height={160} viewBox="0 0 480 160" role="img" aria-label="QPS">
			<polyline fill="none" stroke="currentColor" strokeWidth={2} points={points} />
		</svg>
	);
}

export default LoadtestChart;
