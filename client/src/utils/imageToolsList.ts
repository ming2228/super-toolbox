import type {ImageOps, PixelBuffer} from "./imageToolsTypes.ts";

export function setCurrentId(id: string, available: string[]): string {
	return available.includes(id) ? id : (available[0] ?? "");
}

/** Drop stale preview/crop-drag and bump apply generation when current image or source changes. */
export function invalidateOnImageSwitch(applyGen: number): {
	applyGen: number;
	preview: null;
	draftCrop: null;
	cropDrag: null;
} {
	return {applyGen: applyGen + 1, preview: null, draftCrop: null, cropDrag: null};
}

export function scaleOpsForPreview(ops: ImageOps, scale: number): ImageOps {
	if (scale === 1) return ops;
	const crop = ops.crop
		? {
				x: ops.crop.x * scale,
				y: ops.crop.y * scale,
				width: ops.crop.width * scale,
				height: ops.crop.height * scale
			}
		: null;
	const resize =
		ops.resize.mode === "pixels"
			? {
					mode: "pixels" as const,
					width: ops.resize.width == null ? undefined : Math.max(1, Math.round(ops.resize.width * scale)),
					height: ops.resize.height == null ? undefined : Math.max(1, Math.round(ops.resize.height * scale))
				}
			: ops.resize;
	return {...ops, crop, resize};
}

export type PreviewDownscaleCache = Map<
	string,
	{source: PixelBuffer; buffer: PixelBuffer; scale: number}
>;

export function downscaleForPreview(src: PixelBuffer, maxEdge: number): {buffer: PixelBuffer; scale: number} {
	const edge = Math.max(src.width, src.height);
	if (edge <= maxEdge || src.width < 1 || src.height < 1) return {buffer: src, scale: 1};
	const scale = maxEdge / edge;
	const w = Math.max(1, Math.round(src.width * scale));
	const h = Math.max(1, Math.round(src.height * scale));
	const dst: PixelBuffer = {data: new Uint8ClampedArray(w * h * 4), width: w, height: h};
	for (let y = 0; y < h; y++) {
		const sy = Math.min(src.height - 1, Math.floor((y * src.height) / h));
		for (let x = 0; x < w; x++) {
			const sx = Math.min(src.width - 1, Math.floor((x * src.width) / w));
			const si = (sy * src.width + sx) * 4;
			const di = (y * w + x) * 4;
			dst.data[di] = src.data[si];
			dst.data[di + 1] = src.data[si + 1];
			dst.data[di + 2] = src.data[si + 2];
			dst.data[di + 3] = src.data[si + 3];
		}
	}
	return {buffer: dst, scale};
}

export function cachedDownscaleForPreview(
	cache: PreviewDownscaleCache,
	id: string,
	src: PixelBuffer,
	maxEdge: number
): {buffer: PixelBuffer; scale: number} {
	const hit = cache.get(id);
	if (hit && hit.source === src) return {buffer: hit.buffer, scale: hit.scale};
	const result = downscaleForPreview(src, maxEdge);
	cache.set(id, {source: src, buffer: result.buffer, scale: result.scale});
	return result;
}

export function cropRectFromDrag(
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	boundW: number,
	boundH: number
): {x: number; y: number; width: number; height: number} | null {
	if (boundW < 1 || boundH < 1) return null;
	const left = Math.floor(Math.max(0, Math.min(x0, x1, boundW)));
	const top = Math.floor(Math.max(0, Math.min(y0, y1, boundH)));
	const right = Math.ceil(Math.max(0, Math.min(Math.max(x0, x1), boundW)));
	const bottom = Math.ceil(Math.max(0, Math.min(Math.max(y0, y1), boundH)));
	const width = right - left;
	const height = bottom - top;
	if (width < 1 || height < 1) return null;
	return {x: left, y: top, width, height};
}
