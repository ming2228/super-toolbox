import path from "path";
import sharp from "sharp";
import type {ImageConvertConfig, ImageConvertFormat} from "./imageConvertConfig.js";
import utils from "./utils.js";

export function originalExtension(originalName: string): string {
	const parts = originalName.split(".");
	return "." + parts[parts.length - 1];
}

export function buildConvertedObjectKey(prefix: string, renamePrefix: string | undefined, ext: string): string {
	return prefix + utils.randomFileName(renamePrefix) + ext;
}

export function buildUploadObjectKey(prefix: string, renamePrefix: string | undefined, originalName: string, convertedExt?: string, randomName = true): string {
	if (randomName) return buildConvertedObjectKey(prefix, renamePrefix, convertedExt ?? originalExtension(originalName));
	const name = path.posix.basename(originalName.replace(/\\/g, "/"));
	if (!name || name === "." || name === "..") throw new Error("文件名不合法");
	return prefix + (convertedExt ? name.slice(0, name.length - path.posix.extname(name).length) + convertedExt : name);
}

const MIME = new Set([
	"image/jpeg",
	"image/png",
	"image/webp",
	"image/gif",
	"image/bmp",
	"image/tiff"
]);

const EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);

export function isConvertibleImage(mime: string, originalName: string): boolean {
	const lowerMime = (mime || "").toLowerCase();
	if (MIME.has(lowerMime)) return true;
	const ext = path.extname(originalName || "").toLowerCase();
	return EXT.has(ext);
}

const TARGET_MIMES: Record<Exclude<ImageConvertFormat, "none">, string[]> = {
	jpeg: ["image/jpeg"],
	png: ["image/png"],
	webp: ["image/webp"]
};

const TARGET_EXTS: Record<Exclude<ImageConvertFormat, "none">, string[]> = {
	jpeg: [".jpg", ".jpeg"],
	png: [".png"],
	webp: [".webp"]
};

export function sourceMatchesConvertFormat(mime: string, originalName: string, format: ImageConvertFormat): boolean {
	if (format === "none") return false;
	const lowerMime = (mime || "").toLowerCase();
	if (TARGET_MIMES[format].includes(lowerMime)) return true;
	const ext = path.extname(originalName || "").toLowerCase();
	return TARGET_EXTS[format].includes(ext);
}

export function targetExtension(format: ImageConvertFormat): string | null {
	if (format === "jpeg") return ".jpg";
	if (format === "png") return ".png";
	if (format === "webp") return ".webp";
	return null;
}

export function targetContentType(format: ImageConvertFormat): string | null {
	if (format === "jpeg") return "image/jpeg";
	if (format === "png") return "image/png";
	if (format === "webp") return "image/webp";
	return null;
}

function matteToRgb(hex: string): {r: number; g: number; b: number} {
	const h = hex.replace("#", "");
	return {
		r: parseInt(h.slice(0, 2), 16),
		g: parseInt(h.slice(2, 4), 16),
		b: parseInt(h.slice(4, 6), 16)
	};
}

export type ConvertUploadResult =
	| {skipped: true; body: Buffer}
	| {skipped: false; body: Buffer; contentType: string; ext: string};

export async function convertUploadImage(input: {
	body: Buffer;
	mime: string;
	originalName: string;
	convert: ImageConvertConfig;
}): Promise<ConvertUploadResult> {
	const format = input.convert.format;
	if (format === "none" || !isConvertibleImage(input.mime, input.originalName)) {
		return {skipped: true, body: input.body};
	}
	if (sourceMatchesConvertFormat(input.mime, input.originalName, format)) {
		return {skipped: true, body: input.body};
	}
	const ext = targetExtension(format);
	const contentType = targetContentType(format);
	if (!ext || !contentType) {
		return {skipped: true, body: input.body};
	}
	try {
		let pipeline = sharp(input.body, {animated: false, pages: 1});
		if (format === "jpeg") {
			pipeline = pipeline.flatten({background: matteToRgb(input.convert.matteColor)}).jpeg({
				quality: input.convert.jpegQuality
			});
		} else if (format === "png") {
			pipeline = pipeline.png();
		} else {
			pipeline = input.convert.webpLossless
				? pipeline.webp({lossless: true})
				: pipeline.webp({quality: input.convert.webpQuality});
		}
		const body = await pipeline.toBuffer();
		return {skipped: false, body, contentType, ext};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`转换失败：${message}`);
	}
}
