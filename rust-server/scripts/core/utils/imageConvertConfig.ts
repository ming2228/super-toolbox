import {getConfigContent, upsertConfig} from "./vaultDb.js";

export const CONFIG_ID_COS_IMAGE_CONVERT = "cos_image_convert";
export const COS_IMAGE_CONVERT_NOTE = "COS 上传图片转换全局配置";

export type ImageConvertFormat = "none" | "jpeg" | "png" | "webp";

export type ImageConvertConfig = {
	format: ImageConvertFormat;
	jpegQuality: number;
	webpLossless: boolean;
	webpQuality: number;
	matteColor: string;
};

export const DEFAULT_IMAGE_CONVERT_CONFIG: ImageConvertConfig = {
	format: "none",
	jpegQuality: 100,
	webpLossless: true,
	webpQuality: 100,
	matteColor: "#ffffff"
};

const FORMATS = new Set<ImageConvertFormat>(["none", "jpeg", "png", "webp"]);

function clampQuality(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100 ? value : 100;
}

function normalizeMatte(value: unknown): string {
	if (typeof value !== "string") return "#ffffff";
	const m = value.trim().match(/^#([0-9a-fA-F]{6})$/);
	return m ? `#${m[1].toLowerCase()}` : "#ffffff";
}

export function normalizeImageConvertConfig(input: unknown): ImageConvertConfig {
	const src = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
	const formatRaw = src.format;
	if ("format" in src && (typeof formatRaw !== "string" || !FORMATS.has(formatRaw as ImageConvertFormat))) {
		return {...DEFAULT_IMAGE_CONVERT_CONFIG};
	}
	const format = typeof formatRaw === "string" && FORMATS.has(formatRaw as ImageConvertFormat)
		? formatRaw as ImageConvertFormat
		: "none";
	return {
		format,
		jpegQuality: clampQuality(src.jpegQuality),
		webpLossless: typeof src.webpLossless === "boolean" ? src.webpLossless : true,
		webpQuality: clampQuality(src.webpQuality),
		matteColor: normalizeMatte(src.matteColor)
	};
}

export function getImageConvertConfig(): ImageConvertConfig {
	const raw = getConfigContent(CONFIG_ID_COS_IMAGE_CONVERT);
	if (raw == null || raw === "") {
		return {...DEFAULT_IMAGE_CONVERT_CONFIG};
	}
	try {
		return normalizeImageConvertConfig(JSON.parse(raw));
	} catch {
		return {...DEFAULT_IMAGE_CONVERT_CONFIG};
	}
}

export function saveImageConvertConfig(input: unknown): ImageConvertConfig {
	const merged = normalizeImageConvertConfig({
		...getImageConvertConfig(),
		...(input && typeof input === "object" && !Array.isArray(input) ? input : {})
	});
	upsertConfig(CONFIG_ID_COS_IMAGE_CONVERT, JSON.stringify(merged), COS_IMAGE_CONVERT_NOTE);
	return merged;
}
