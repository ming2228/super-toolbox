import type {ImageOps, PixelBuffer, RgbaColor, TrimSides} from "./imageToolsTypes.ts";
import {imageTrimBounds} from "./imageToolsPipeline.ts";

export type CropMode = "free" | "transparent" | "color";
export type CropRect = NonNullable<ImageOps["crop"]>;
export type CropSettings = {
	mode: CropMode; freeCrop: CropRect | null; color: RgbaColor; tolerance: number; sides: TrimSides;
};

/** Convert existing post-trim crop coordinates back to the original image. */
export function createCropSettings(source: PixelBuffer, ops: ImageOps): CropSettings {
	let freeCrop: CropRect | null = ops.crop;
	if (ops.trim.enabled) {
		const bounds = imageTrimBounds(source, ops.trim);
		if (bounds.width > 0 && bounds.height > 0) {
			const crop = ops.crop ?? {x: 0, y: 0, width: bounds.width, height: bounds.height};
			const x = Math.floor(Math.max(0, Math.min(bounds.width, crop.x)));
			const y = Math.floor(Math.max(0, Math.min(bounds.height, crop.y)));
			const right = Math.floor(Math.max(0, Math.min(bounds.width, crop.x + crop.width)));
			const bottom = Math.floor(Math.max(0, Math.min(bounds.height, crop.y + crop.height)));
			freeCrop = {x: bounds.x + x, y: bounds.y + y, width: right - x, height: bottom - y};
		} else freeCrop = null;
	}
	return {mode: "free", freeCrop, color: {...(ops.trim.color ?? {r: 255, g: 255, b: 255, a: 255})},
		tolerance: ops.trim.mode === "color" ? ops.trim.tolerance : 10, sides: {...ops.trim.sides}};
}

export function cropOpsFromSettings(ops: ImageOps, settings: CropSettings): ImageOps {
	const free = settings.mode === "free";
	return {...ops, trim: {...ops.trim, enabled: !free, mode: settings.mode === "color" ? "color" : "transparent",
		tolerance: settings.tolerance, sides: {...settings.sides}, color: {...settings.color}},
		crop: free ? settings.freeCrop : null};
}

export function cropRectForSettings(source: PixelBuffer, settings: CropSettings): CropRect {
	if (settings.mode === "free") return settings.freeCrop ?? {x: 0, y: 0, width: source.width, height: source.height};
	return imageTrimBounds(source, {enabled: true, mode: settings.mode, color: settings.color,
		tolerance: settings.tolerance, sides: settings.sides});
}

export function sampleImageColor(source: PixelBuffer, x: number, y: number): RgbaColor | null {
	if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= source.width || y >= source.height) return null;
	const index = (Math.floor(y) * source.width + Math.floor(x)) * 4;
	return {r: source.data[index], g: source.data[index + 1], b: source.data[index + 2], a: source.data[index + 3]};
}

export function rgbaColorCss(color: RgbaColor): string {
	return `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a / 255})`;
}
