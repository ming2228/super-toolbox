import type {ImageOps, PixelBuffer} from "./imageToolsTypes.ts";

function emptyBuffer(): PixelBuffer {
	return {data: new Uint8ClampedArray(0), width: 0, height: 0};
}

function getPixel(src: PixelBuffer, x: number, y: number): [number, number, number, number] {
	const i = (y * src.width + x) * 4;
	return [src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]];
}

function setPixel(dst: PixelBuffer, x: number, y: number, r: number, g: number, b: number, a: number): void {
	const i = (y * dst.width + x) * 4;
	dst.data[i] = r;
	dst.data[i + 1] = g;
	dst.data[i + 2] = b;
	dst.data[i + 3] = a;
}

function copyRect(src: PixelBuffer, x: number, y: number, width: number, height: number): PixelBuffer {
	if (width < 1 || height < 1) return emptyBuffer();
	const dst: PixelBuffer = {data: new Uint8ClampedArray(width * height * 4), width, height};
	for (let dy = 0; dy < height; dy++) {
		for (let dx = 0; dx < width; dx++) {
			const [r, g, b, a] = getPixel(src, x + dx, y + dy);
			setPixel(dst, dx, dy, r, g, b, a);
		}
	}
	return dst;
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
	trim: ImageOps["trim"],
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

export function imageTrimBounds(src: PixelBuffer, trim: ImageOps["trim"]): {x: number; y: number; width: number; height: number} {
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

function nearestResize(src: PixelBuffer, dstW: number, dstH: number): PixelBuffer {
	if (dstW < 1 || dstH < 1 || src.width < 1 || src.height < 1) return emptyBuffer();
	const dst: PixelBuffer = {data: new Uint8ClampedArray(dstW * dstH * 4), width: dstW, height: dstH};
	for (let y = 0; y < dstH; y++) {
		const sy = Math.min(src.height - 1, Math.floor((y * src.height) / dstH));
		for (let x = 0; x < dstW; x++) {
			const sx = Math.min(src.width - 1, Math.floor((x * src.width) / dstW));
			const [r, g, b, a] = getPixel(src, sx, sy);
			setPixel(dst, x, y, r, g, b, a);
		}
	}
	return dst;
}

function rotate90cw(src: PixelBuffer): PixelBuffer {
	const w = src.width, h = src.height;
	if (w < 1 || h < 1) return emptyBuffer();
	const dst: PixelBuffer = {data: new Uint8ClampedArray(w * h * 4), width: h, height: w};
	for (let sy = 0; sy < h; sy++) {
		for (let sx = 0; sx < w; sx++) {
			const [r, g, b, a] = getPixel(src, sx, sy);
			setPixel(dst, h - 1 - sy, sx, r, g, b, a);
		}
	}
	return dst;
}

function applyRotate(src: PixelBuffer, turns: ImageOps["rotateQuarterTurns"]): PixelBuffer {
	let cur = src;
	for (let i = 0; i < turns; i++) cur = rotate90cw(cur);
	return cur;
}

function applyFlip(src: PixelBuffer, flipH: boolean, flipV: boolean): PixelBuffer {
	if (!flipH && !flipV) return src;
	const w = src.width, h = src.height;
	if (w < 1 || h < 1) return emptyBuffer();
	const dst: PixelBuffer = {data: new Uint8ClampedArray(w * h * 4), width: w, height: h};
	for (let y = 0; y < h; y++) {
		const sy = flipV ? h - 1 - y : y;
		for (let x = 0; x < w; x++) {
			const sx = flipH ? w - 1 - x : x;
			const [r, g, b, a] = getPixel(src, sx, sy);
			setPixel(dst, x, y, r, g, b, a);
		}
	}
	return dst;
}

function applyCrop(src: PixelBuffer, crop: NonNullable<ImageOps["crop"]>): PixelBuffer {
	const x0 = Math.max(0, Math.min(src.width, crop.x));
	const y0 = Math.max(0, Math.min(src.height, crop.y));
	const x1 = Math.max(0, Math.min(src.width, crop.x + crop.width));
	const y1 = Math.max(0, Math.min(src.height, crop.y + crop.height));
	const x = Math.floor(x0);
	const y = Math.floor(y0);
	const width = Math.floor(x1) - x;
	const height = Math.floor(y1) - y;
	if (width < 1 || height < 1) return emptyBuffer();
	return copyRect(src, x, y, width, height);
}

function applyResize(src: PixelBuffer, resize: ImageOps["resize"]): PixelBuffer {
	if (resize.mode === "none") return src;
	if (src.width < 1 || src.height < 1) return emptyBuffer();

	if (resize.mode === "percent") {
		const percent = resize.percent;
		if (percent == null) return src;
		const dstW = Math.max(1, Math.round((src.width * percent) / 100));
		const dstH = Math.max(1, Math.round((src.height * percent) / 100));
		return nearestResize(src, dstW, dstH);
	}

	const hasW = resize.width != null;
	const hasH = resize.height != null;
	if (!hasW && !hasH) return src;

	let dstW: number;
	let dstH: number;
	if (hasW && hasH) {
		dstW = resize.width!;
		dstH = resize.height!;
	} else if (hasW) {
		dstW = resize.width!;
		dstH = Math.round((src.height * dstW) / src.width);
	} else {
		dstH = resize.height!;
		dstW = Math.round((src.width * dstH) / src.height);
	}
	return nearestResize(src, dstW, dstH);
}

function applyColor(src: PixelBuffer, ops: ImageOps): PixelBuffer {
	if (ops.brightness === 0 && ops.contrast === 0 && !ops.grayscale && !ops.invert) return src;
	if (src.width < 1 || src.height < 1) return src;

	const dst: PixelBuffer = {data: new Uint8ClampedArray(src.data), width: src.width, height: src.height};
	const add = (ops.brightness / 100) * 255;
	const f = (ops.contrast + 100) / 100;
	const data = dst.data;
	for (let i = 0; i < data.length; i += 4) {
		let r = data[i] + add;
		let g = data[i + 1] + add;
		let b = data[i + 2] + add;
		r = (r - 128) * f + 128;
		g = (g - 128) * f + 128;
		b = (b - 128) * f + 128;
		data[i] = r;
		data[i + 1] = g;
		data[i + 2] = b;
		r = data[i];
		g = data[i + 1];
		b = data[i + 2];
		if (ops.grayscale) {
			const y = 0.299 * r + 0.587 * g + 0.114 * b;
			r = y;
			g = y;
			b = y;
		}
		if (ops.invert) {
			r = 255 - r;
			g = 255 - g;
			b = 255 - b;
		}
		data[i] = r;
		data[i + 1] = g;
		data[i + 2] = b;
	}
	return dst;
}

export function applyImageOps(src: PixelBuffer, ops: ImageOps): PixelBuffer {
	let cur = src;

	const bounds = imageTrimBounds(cur, ops.trim);
	if (bounds.width < 1 || bounds.height < 1) return emptyBuffer();
	if (bounds.width !== cur.width || bounds.height !== cur.height || bounds.x !== 0 || bounds.y !== 0) {
		cur = copyRect(cur, bounds.x, bounds.y, bounds.width, bounds.height);
	}

	if (ops.crop) {
		cur = applyCrop(cur, ops.crop);
		if (cur.width < 1 || cur.height < 1) return emptyBuffer();
	}

	cur = applyRotate(cur, ops.rotateQuarterTurns);
	cur = applyFlip(cur, ops.flipH, ops.flipV);
	cur = applyResize(cur, ops.resize);
	cur = applyColor(cur, ops);
	return cur;
}
