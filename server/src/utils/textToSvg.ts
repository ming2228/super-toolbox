import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";
import opentype, {type Font} from "opentype.js";

import {
	getDefaultBundledFontPath,
	resolveBundledFontPath
} from "./bundledFonts.js";

/**
 * - auto: 宽高均按轮廓撑开
 * - fixed-height: 高度指定、宽度自动；默认保持字号不拉伸，在画布内垂直居中
 * - fixed: 宽高均指定
 */
export type TextToSvgCanvasMode = "auto" | "fixed-height" | "fixed";

/** SVG 画布尺寸取整方式：exact 与 path 包围盒一致；ceil 向上取整避免曲线被裁切 */
export type CanvasSizeRound = "exact" | "ceil";

export interface TextToSvgOptions {
	text: string;
	fontSize?: number;
	fill?: string;
	canvasMode?: TextToSvgCanvasMode;
	/** fixed 模式下的画布宽 */
	width?: number;
	/** fixed 模式下的画布高 */
	height?: number;
	/**
	 * fixed：true 时缩放到画布内（左上对齐）；false 保持字号不缩放
	 * fixed-height：true 时按高度撑满画布；false 保持字号并在画布内垂直居中（仅过高时缩小）
	 */
	fitInCanvas?: boolean;
	/** fixed / fixed-height + fitInCanvas 时画布内边距比例 0~0.45 */
	padding?: number;
	/** 输出 SVG 宽高取整，默认 exact（与 path 包围盒一致） */
	canvasSizeRound?: CanvasSizeRound;
}

export interface TextToSvgResult {
	svg: string;
	viewBox: string;
	width: number;
	height: number;
	/** 未缩放时 path 包围盒宽高 */
	pathWidth: number;
	pathHeight: number;
	/** 若发生缩放，记录统一缩放比 */
	scale?: number;
	canvasMode: TextToSvgCanvasMode;
	missingChars: string[];
	fontName: string;
}

function resolveDefaultFontPath(): string | null {
	if (process.env.DEFAULT_FONT_PATH && fs.existsSync(process.env.DEFAULT_FONT_PATH)) {
		return process.env.DEFAULT_FONT_PATH;
	}
	return getDefaultBundledFontPath();
}

/** 按内置字体文件名加载 */
export function loadBundledFontByName(filename: string): string {
	return resolveBundledFontPath(filename);
}

function loadFont(buffer?: Buffer, filePath?: string): Font {
	let data: Buffer | null = buffer ?? null;
	if (!data && filePath) {
		data = fs.readFileSync(filePath);
	}
	if (!data) {
		const defaultPath = resolveDefaultFontPath();
		if (defaultPath) {
			data = fs.readFileSync(defaultPath);
		}
	}
	if (!data) {
		throw new Error(
			"未找到字体文件：请上传 .ttf/.otf，或将中文字体放到 server/src/assets/fonts/NotoSansSC-Regular.otf（见 server/src/assets/fonts/README.md）"
		);
	}
	return opentype.parse(data);
}

function findMissingChars(font: Font, text: string): string[] {
	const missing: string[] = [];
	const seen = new Set<string>();

	for (const char of [...text]) {
		if (seen.has(char)) continue;
		seen.add(char);
		const glyph = font.charToGlyph(char);
		if (glyph.name === ".notdef" || glyph.name === ".null") {
			missing.push(char);
		}
	}
	return missing;
}

function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function ceilPositive(n: number): number {
	return Math.max(1, Math.ceil(n));
}

function roundDim(n: number, mode: CanvasSizeRound): number {
	if (mode === "ceil") {
		return ceilPositive(n);
	}
	return Math.max(0.01, Math.round(n * 1000) / 1000);
}

function formatDim(n: number): string {
	const rounded = Math.round(n * 1000) / 1000;
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/\.?0+$/, "");
}

function buildSvgDocument(options: {
	d: string;
	viewBoxW: number;
	viewBoxH: number;
	fill: string;
	scale?: number;
	translateX?: number;
	translateY?: number;
}): string {
	const {d, viewBoxW, viewBoxH, fill, scale = 1, translateX = 0, translateY = 0} = options;
	const w = formatDim(viewBoxW);
	const h = formatDim(viewBoxH);

	const needsTransform =
		Math.abs(scale - 1) > 1e-6 ||
		Math.abs(translateX) > 1e-6 ||
		Math.abs(translateY) > 1e-6;

	const pathEl = `<path d="${d}" fill="${escapeXml(fill)}"/>`;
	const inner = needsTransform
		? `<g transform="translate(${translateX.toFixed(2)}, ${translateY.toFixed(2)}) scale(${scale.toFixed(6)})">${pathEl}</g>`
		: pathEl;

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
  ${inner}
</svg>`;
}

/**
 * 使用 opentype.js 将文字转为仅含 path 的 SVG（path 轮廓左上对齐 0,0）
 */
export function textToSvg(
	fontSource: Buffer | string | undefined,
	options: TextToSvgOptions
): TextToSvgResult {
	const text = options.text?.trim();
	if (!text) {
		throw new Error("请输入要转换的文字");
	}

	const fontSize = options.fontSize ?? 72;
	const fill = options.fill ?? "#333333";
	const canvasMode: TextToSvgCanvasMode = options.canvasMode ?? "auto";
	const fitInCanvas = options.fitInCanvas !== false;
	const padding = Math.min(0.45, Math.max(0, options.padding ?? 0));
	const sizeRound: CanvasSizeRound = options.canvasSizeRound ?? "ceil";

	const font =
		typeof fontSource === "string"
			? loadFont(undefined, fontSource)
			: fontSource
				? loadFont(fontSource)
				: loadFont();

	const missingChars = findMissingChars(font, text);
	if (missingChars.length > 0) {
		throw new Error(
			`字体中缺少以下字符：${missingChars.join("、")}，请更换包含这些字的字体文件`
		);
	}

	// 先生成路径，再平移使包围盒左上角落在 (0,0)
	const rawPath = font.getPath(text, 0, 0, fontSize);
	const rawBbox = rawPath.getBoundingBox();
	const pathWidth = rawBbox.x2 - rawBbox.x1 || 1;
	const pathHeight = rawBbox.y2 - rawBbox.y1 || 1;

	const pathAtOrigin = font.getPath(text, -rawBbox.x1, -rawBbox.y1, fontSize);
	const originBbox = pathAtOrigin.getBoundingBox();
	const d = pathAtOrigin.toPathData(2);

	const contentW = originBbox.x2 - originBbox.x1 || pathWidth;
	const contentH = originBbox.y2 - originBbox.y1 || pathHeight;

	const fontFamilyName =
		font.names.fontFamily?.en ||
		font.names.fontFamily?.zh ||
		font.names.fullName?.en ||
		"custom-font";

	if (canvasMode === "auto") {
		const width = roundDim(contentW, sizeRound);
		const height = roundDim(contentH, sizeRound);
		const svg = buildSvgDocument({
			d,
			viewBoxW: width,
			viewBoxH: height,
			fill
		});

		return {
			svg,
			viewBox: `0 0 ${formatDim(width)} ${formatDim(height)}`,
			width,
			height,
			pathWidth: contentW,
			pathHeight: contentH,
			canvasMode: "auto",
			missingChars,
			fontName: fontFamilyName
		};
	}

	if (canvasMode === "fixed-height") {
		const targetHeight = roundDim(options.height ?? contentH, sizeRound);
		const padY = targetHeight * padding;
		const innerH = targetHeight * (1 - padding * 2);

		let scale = 1;
		if (fitInCanvas) {
			// 按画布高度撑满（旧行为）
			scale = innerH / contentH;
		} else if (contentH > innerH) {
			// 保持字号；仅当轮廓高于画布时等比缩小
			scale = innerH / contentH;
		}

		const scaledH = contentH * scale;
		const scaledW = contentW * scale;
		const width = roundDim(scaledW, sizeRound);
		// 垂直居中（未撑满时上下留白）
		const offsetY = padY + (innerH - scaledH) / 2;

		const svg = buildSvgDocument({
			d,
			viewBoxW: width,
			viewBoxH: targetHeight,
			fill,
			scale,
			translateX: 0,
			translateY: offsetY
		});

		return {
			svg,
			viewBox: `0 0 ${formatDim(width)} ${formatDim(targetHeight)}`,
			width,
			height: targetHeight,
			pathWidth: contentW,
			pathHeight: contentH,
			scale,
			canvasMode: "fixed-height",
			missingChars,
			fontName: fontFamilyName
		};
	}

	const width = roundDim(options.width ?? contentW, sizeRound);
	const height = roundDim(options.height ?? contentH, sizeRound);

	if (fitInCanvas) {
		const innerW = width * (1 - padding * 2);
		const innerH = height * (1 - padding * 2);
		const scale = Math.min(innerW / contentW, innerH / contentH);
		const offsetX = width * padding;
		const offsetY = height * padding;

		const svg = buildSvgDocument({
			d,
			viewBoxW: width,
			viewBoxH: height,
			fill,
			scale,
			translateX: offsetX,
			translateY: offsetY
		});

		return {
			svg,
			viewBox: `0 0 ${width} ${height}`,
			width,
			height,
			pathWidth: contentW,
			pathHeight: contentH,
			canvasMode: "fixed",
			missingChars,
			fontName: fontFamilyName
		};
	}

	// fixed + 不缩放：path 从 (0,0) 起绘，画布为用户指定尺寸
	const svg = buildSvgDocument({
		d,
		viewBoxW: width,
		viewBoxH: height,
		fill
	});

	return {
		svg,
		viewBox: `0 0 ${width} ${height}`,
		width,
		height,
		pathWidth: contentW,
		pathHeight: contentH,
		canvasMode: "fixed",
		missingChars,
		fontName: fontFamilyName
	};
}

export function getDefaultFontPath(): string | null {
	return resolveDefaultFontPath();
}

export {listBundledFonts, getBundledFontsDir} from "./bundledFonts.js";
