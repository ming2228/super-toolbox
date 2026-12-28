export type Spot = {label: string; points: [number, number][]};

// PaddleOCR-VL emits one line per quadrilateral. Each axis is relative to
// the image, independent of its raster dimensions or the current zoom.
export function parseSpots(text: string): Spot[] {
	const result: Spot[] = [];
	for (const line of text.trim().replace(/<\/s>$/, "").split(/\r?\n/)) {
		const start = line.indexOf("<|LOC_");
		if (start <= 0) continue;
		const label = line.slice(0, start).trim();
		const coords = line.slice(start).trim();
		if (!label || !/^(?:<\|LOC_\d{1,4}\|>\s*){8}$/.test(coords)) continue;
		const values = Array.from(coords.matchAll(/\d+/g), n => Number(n[0]));
		if (values.some(n => n > 1000)) continue;
		const points: Spot["points"] = [];
		for (let i = 0; i < 8; i += 2) points.push([values[i], values[i + 1]]);
		const area = points.reduce((sum, [x, y], i) => {
			const [x2, y2] = points[(i + 1) % points.length];
			return sum + x * y2 - y * x2;
		}, 0);
		if (area !== 0) result.push({label, points});
	}
	return result;
}
