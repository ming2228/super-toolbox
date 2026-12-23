type Frame = Pick<ImageData, "width" | "height" | "data">;

export type Match = {shift: number; seam: number} | "same" | "missing";

// Only vote with pixels that changed during the scroll. Static toolbars, blank
// margins and sidebars should never give an arbitrary offset a high score.
export function matchScroll(before: Frame, after: Frame): Match {
	const {width, height} = before;
	if (after.width !== width || after.height !== height) return "missing";
	const stride = Math.max(1, Math.floor(width / 96));
	const rows: number[][] = [];
	const a = before.data, b = after.data;
	for (let y = 0; y < height; y++) {
		const row: number[] = [];
		for (let x = Math.floor(stride / 2); x < width; x += stride) {
			const i = (y * width + x) * 4;
			if (Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]) > 36) row.push(i);
		}
		rows.push(row);
	}
	const top = rows.findIndex(r => r.length);
	const bottom = rows.findLastIndex(r => r.length) + 1;
	if (top < 0) return "same";
	const minimum = Math.max(8, Math.floor((bottom - top) / 8));
	let best = 0;
	let result: Match = "missing";
	const step = Math.max(1, Math.floor((bottom - top) / 160));
	for (let shift = 1; shift <= bottom - top - minimum; shift++) {
		const offset = width * shift * 4;
		let hits = 0, count = 0, confidence = 0;
		for (let y = top; y < bottom - shift; y += step) {
			const row = rows[y];
			if (!row.length) continue;
			let same = 0, quality = 0;
			const sample = Math.ceil(row.length / 12);
			for (let k = 0; k < row.length; k += sample) {
				const i = row[k], j = i + offset;
				const error = Math.abs(a[j] - b[i]) + Math.abs(a[j+1] - b[i+1]) + Math.abs(a[j+2] - b[i+2]);
				if (error < 30) {
					same++;
					quality += 1 - error / 30;
				}
			}
			const samples = Math.ceil(row.length / sample);
			if (same >= samples * 0.7) {
				hits++;
				confidence += quality / samples;
			}
			count++;
		}
		const score = confidence / count * Math.sqrt(hits);
		if (hits >= 5 && hits >= count * 0.7 && score > best) {
			best = score;
			// Cut in the overlapping content, replacing the old footer with
			// the new one and retaining the header of the first frame.
			result = {shift, seam: Math.floor((top + bottom - shift) / 2)};
		}
	}
	return result;
}

export function canvasOf(width: number, height: number) {
	if (width > 32760 || height > 32760 || width * height > 48000000) throw Error("图片过大，请分段截图");
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

export function appendScroll(output: HTMLCanvasElement, next: HTMLCanvasElement, match: Exclude<Match, string>) {
	const {shift, seam} = match;
	const joined = canvasOf(output.width, output.height + shift);
	const cut = joined.height - next.height + seam;
	const ctx = joined.getContext("2d")!;
	ctx.drawImage(output, 0, 0, output.width, cut, 0, 0, output.width, cut);
	ctx.drawImage(next, 0, seam, next.width, next.height - seam, 0, cut, next.width, next.height - seam);
	return joined;
}
