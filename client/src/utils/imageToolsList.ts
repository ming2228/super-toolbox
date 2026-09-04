import type {ImageOps} from "./imageToolsTypes.ts";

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
