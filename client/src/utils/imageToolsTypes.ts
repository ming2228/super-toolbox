import {createColorReplaceSettings, type ColorReplaceSettings} from '../../../shared/imageColorReplace.ts';
/** Each RGBA channel uses a byte value from 0 to 255. */
export type RgbaColor = {r: number; g: number; b: number; a: number};
export type TrimMode = "transparent" | "nearWhite" | "corner" | "color";
export type TrimSides = {top: boolean; bottom: boolean; left: boolean; right: boolean};
export type ExportFormat = "jpeg" | "png" | "webp";
export type SourceKind = "jpeg" | "png" | "webp" | "gif" | "bmp" | "tiff" | "unknown";

export type ImageOps = {
	trim: {enabled: boolean; mode: TrimMode; tolerance: number; sides: TrimSides; color?: RgbaColor};
	crop: {x: number; y: number; width: number; height: number} | null;
	rotateQuarterTurns: 0 | 1 | 2 | 3;
	flipH: boolean;
	flipV: boolean;
	resize: {mode: "none" | "pixels" | "percent"; width?: number; height?: number; percent?: number};
	brightness: number;
	contrast: number;
	grayscale: boolean;
	invert: boolean;
	colorReplace?: ColorReplaceSettings;
	export: {format: ExportFormat; jpegQuality: number; webpLossless: boolean; webpQuality: number};
};

export type PixelBuffer = {data: Uint8ClampedArray; width: number; height: number};

const KIND_EXT: [SourceKind, string[]][] = [
	["jpeg", [".jpg", ".jpeg"]],
	["png", [".png"]],
	["webp", [".webp"]],
	["gif", [".gif"]],
	["bmp", [".bmp"]],
	["tiff", [".tif", ".tiff"]]
];

const KIND_MIME: Record<string, SourceKind> = {
	"image/jpeg": "jpeg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/bmp": "bmp",
	"image/tiff": "tiff"
};

export function sourceKindFromFile(file: {type: string; name: string}): SourceKind {
	const mime = (file.type || "").toLowerCase();
	if (KIND_MIME[mime]) return KIND_MIME[mime];
	const lower = (file.name || "").toLowerCase();
	const dot = lower.lastIndexOf(".");
	const ext = dot >= 0 ? lower.slice(dot) : "";
	for (const [kind, exts] of KIND_EXT) {
		if (exts.includes(ext)) return kind;
	}
	return "unknown";
}

export function defaultExportFormat(kind: SourceKind): ExportFormat {
	if (kind === "jpeg" || kind === "png" || kind === "webp") return kind;
	return "png";
}

export function createDefaultImageOps(kind: SourceKind): ImageOps {
	return {
		trim: {
			enabled: false,
			mode: "transparent",
			tolerance: 10,
			sides: {top: true, bottom: true, left: true, right: true}
		},
		crop: null,
		rotateQuarterTurns: 0,
		flipH: false,
		flipV: false,
		resize: {mode: "none"},
		brightness: 0,
		contrast: 0,
		grayscale: false,
		invert: false,
		colorReplace: createColorReplaceSettings(),
		export: {
			format: defaultExportFormat(kind),
			jpegQuality: 100,
			webpLossless: true,
			webpQuality: 100
		}
	};
}
