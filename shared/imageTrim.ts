/** Shared pixel-space trim rules used by the browser and Node batch pipeline. */
export type PixelBuffer={width:number;height:number;data:Uint8Array|Uint8ClampedArray};
export type TrimSettings={enabled:boolean;mode:"transparent"|"nearWhite"|"corner"|"color";tolerance:number;color?:{r:number;g:number;b:number;a:number};sides:{top:boolean;bottom:boolean;left:boolean;right:boolean}};

function getPixel(src: PixelBuffer, x: number, y: number): [number, number, number, number] {
	const i = (y * src.width + x) * 4;
	return [src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]];
}

function cornerAverage(src: PixelBuffer): [number, number, number] | null {
	if (src.width < 1 || src.height < 1) return null;
	const corners: [number, number][] = [
		[0, 0],
		[src.width - 1, 0],
		[0, src.height - 1],
		[src.width - 1, src.height - 1]
	];
	let r = 0, g = 0, b = 0, n = 0;
	for (const [x, y] of corners) {
		const p = getPixel(src, x, y);
		if (p[3] > 0) {
			r += p[0];
			g += p[1];
			b += p[2];
			n++;
		}
	}
	if (n === 0) return null;
	return [r / n, g / n, b / n];
}

function isBlank(
	src: PixelBuffer,
	x: number,
	y: number,
	trim: TrimSettings,
	t: number,
	avg: [number, number, number] | null
): boolean {
	const [r, g, b, a] = getPixel(src, x, y);
	if (trim.mode === "transparent") return a === 0;
	if (trim.mode === "nearWhite") {
		return 255 - r <= t && 255 - g <= t && 255 - b <= t;
	}
	if (trim.mode === "color") {
		const color = trim.color;
		if (!color) return false;
		if (a === 0 && color.a === 0) return true;
		return Math.abs(r - color.r) <= t && Math.abs(g - color.g) <= t && Math.abs(b - color.b) <= t && Math.abs(a - color.a) <= t;
	}
	if (!avg) return false;
	return Math.abs(r - avg[0]) <= t && Math.abs(g - avg[1]) <= t && Math.abs(b - avg[2]) <= t;
}

export function imageTrimBounds(src: PixelBuffer, trim: TrimSettings): {x: number; y: number; width: number; height: number} {
	const {width: w, height: h} = src;
	const sides = trim.sides;
	if (!trim.enabled || w < 1 || h < 1 || (!sides.top && !sides.bottom && !sides.left && !sides.right)) {
		return {x: 0, y: 0, width: w, height: h};
	}

	const t = (trim.tolerance / 100) * 255;
	let avg: [number, number, number] | null = null;
	if (trim.mode === "corner") {
		avg = cornerAverage(src);
		if (!avg) return {x: 0, y: 0, width: w, height: h};
	}

	const colBlank = (x: number, y0: number, y1: number) => {
		for (let y = y0; y <= y1; y++) {
			if (!isBlank(src, x, y, trim, t, avg)) return false;
		}
		return true;
	};
	const rowBlank = (y: number, x0: number, x1: number) => {
		for (let x = x0; x <= x1; x++) {
			if (!isBlank(src, x, y, trim, t, avg)) return false;
		}
		return true;
	};

	let x0 = 0, x1 = w - 1, y0 = 0, y1 = h - 1;
	if (sides.left) {
		while (x0 <= x1 && colBlank(x0, y0, y1)) x0++;
	}
	if (sides.right) {
		while (x1 >= x0 && colBlank(x1, y0, y1)) x1--;
	}
	if (sides.top) {
		while (y0 <= y1 && rowBlank(y0, x0, x1)) y0++;
	}
	if (sides.bottom) {
		while (y1 >= y0 && rowBlank(y1, x0, x1)) y1--;
	}

	if (x0 > x1 || y0 > y1) return {x: 0, y: 0, width: 0, height: 0};
	return {x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1};
}
