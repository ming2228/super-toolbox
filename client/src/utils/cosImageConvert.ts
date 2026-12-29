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

const FORMAT_MIMES: Record<Exclude<ImageConvertFormat, "none">, string[]> = {
	jpeg: ["image/jpeg"],
	png: ["image/png"],
	webp: ["image/webp"]
};

const FORMAT_EXTS: Record<Exclude<ImageConvertFormat, "none">, string[]> = {
	jpeg: [".jpg", ".jpeg"],
	png: [".png"],
	webp: [".webp"]
};

/** True when the file is already the selected convert target (no format change). */
export function fileMatchesConvertFormat(file: File, format: ImageConvertFormat): boolean {
	if (format === "none") return false;
	const mime = (file.type || "").toLowerCase();
	if (FORMAT_MIMES[format].includes(mime)) return true;
	const name = file.name || "";
	const dot = name.lastIndexOf(".");
	const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
	return FORMAT_EXTS[format].includes(ext);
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

// Keep completed artifacts only for this upload dialog. The key includes the
// actual File, never a filename or timestamp shared by unrelated selections.
export class ConvertedImages {
	private entries = new Map<File, {key: string; file: File}>();
	private bytes = 0;

	clear() {
		this.entries.clear();
		this.bytes = 0;
	}

	remove(source: File) {
		const entry = this.entries.get(source);
		if (entry) this.bytes -= entry.file.size;
		this.entries.delete(source);
	}

	get(source: File, config: ImageConvertConfig) {
		const entry = this.entries.get(source);
		return entry?.key === JSON.stringify(cloneConvertConfig(config)) ? entry.file : undefined;
	}

	put(source: File, config: ImageConvertConfig, blob: Blob) {
		this.remove(source);
		const {format} = config;
		if (format === "none" || blob.type !== "image/" + format || !blob.size || blob.size > 24 * 1024 * 1024) return;
		const dot = source.name.lastIndexOf(".");
		const stem = dot < 0 ? source.name : source.name.slice(0, dot);
		const file = new File([blob], stem + "." + (format === "jpeg" ? "jpg" : format), {type: blob.type});
		while (this.entries.size >= 12 || this.bytes + file.size > 24 * 1024 * 1024) {
			this.remove(this.entries.keys().next().value!);
		}
		this.entries.set(source, {key: JSON.stringify(cloneConvertConfig(config)), file});
		this.bytes += file.size;
	}

	upload(source: File, config: ImageConvertConfig) {
		const output = this.get(source, config);
		// Sending a larger PNG over the network costs more than repeating the
		// native conversion. Preserve the original server path in that case.
		if (!output || output.size > source.size) return {files: [source], convert: config};
		return {files: [output], convert: {...config, format: "none" as const}};
	}
}
