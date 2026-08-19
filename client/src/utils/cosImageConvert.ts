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

const CONVERTIBLE = new Set([
	"image/jpeg",
	"image/png",
	"image/webp",
	"image/gif",
	"image/bmp",
	"image/tiff"
]);

export function isConvertibleImageFile(file: File): boolean {
	return CONVERTIBLE.has((file.type || "").toLowerCase());
}

export function cloneConvertConfig(cfg: ImageConvertConfig): ImageConvertConfig {
	return {
		format: cfg.format,
		jpegQuality: cfg.jpegQuality,
		webpLossless: cfg.webpLossless,
		webpQuality: cfg.webpQuality,
		matteColor: cfg.matteColor
	};
}

/** ColorPicker `toHexString()` may include alpha (`#rrggbbaa`); server matte is `#` + 6 hex digits. */
export function matteHexFromPicker(hex: string): string {
	return hex.slice(0, 7);
}

export const CONVERT_FORMAT_OPTIONS = [
	{value: "none" as const, label: "不转换"},
	{value: "jpeg" as const, label: "JPEG"},
	{value: "png" as const, label: "PNG"},
	{value: "webp" as const, label: "WebP"}
];
