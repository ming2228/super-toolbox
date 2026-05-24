import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 项目内置字体目录：server/src/assets/fonts */
export const BUNDLED_FONTS_DIR = path.join(__dirname, "../assets/fonts");

const FONT_EXT = /\.(ttf|otf|woff2?)$/i;

export interface BundledFontItem {
	/** 传给 API 的标识，即文件名 */
	id: string;
	/** 展示名称 */
	name: string;
	filename: string;
}

export function getBundledFontsDir(): string {
	return BUNDLED_FONTS_DIR;
}

/** 扫描 server/src/assets/fonts 下的字体文件 */
export function listBundledFonts(): BundledFontItem[] {
	if (!fs.existsSync(BUNDLED_FONTS_DIR)) {
		fs.mkdirSync(BUNDLED_FONTS_DIR, {recursive: true});
		return [];
	}

	return fs
		.readdirSync(BUNDLED_FONTS_DIR)
		.filter((f) => FONT_EXT.test(f) && fs.statSync(path.join(BUNDLED_FONTS_DIR, f)).isFile())
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => ({
			id: filename,
			name: filename,
			filename
		}));
}

/** 根据文件名解析内置字体绝对路径（防路径穿越） */
export function resolveBundledFontPath(filename: string): string {
	const safeName = path.basename(filename);
	if (!FONT_EXT.test(safeName)) {
		throw new Error("仅支持 .ttf / .otf / .woff / .woff2 字体文件");
	}

	const fullPath = path.resolve(BUNDLED_FONTS_DIR, safeName);
	const fontsDirResolved = path.resolve(BUNDLED_FONTS_DIR);

	if (!fullPath.startsWith(fontsDirResolved + path.sep) && fullPath !== fontsDirResolved) {
		throw new Error("非法字体路径");
	}
	if (!fs.existsSync(fullPath)) {
		throw new Error(`内置字体不存在: ${safeName}`);
	}

	return fullPath;
}

export function getDefaultBundledFontPath(): string | null {
	const fonts = listBundledFonts();
	if (fonts.length === 0) return null;

	const preferred = [
		"NotoSansSC-Regular.otf",
		"NotoSansSC-Regular.ttf",
		"default.otf",
		"default.ttf"
	];

	for (const name of preferred) {
		const found = fonts.find((f) => f.filename === name);
		if (found) return resolveBundledFontPath(found.filename);
	}

	return resolveBundledFontPath(fonts[0].filename);
}
