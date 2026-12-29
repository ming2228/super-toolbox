import axios from "./rawInstance.ts";

import {apiUrl} from "./apiBase.ts";

import {browserParsing, queue} from "../parsing/dispatch.ts";

const preview = queue(() => new Worker(new URL("../parsing/iconfont.worker.ts", import.meta.url), {type: "module"}), 10_000);
const BASE_URL = apiUrl("/iconfont");

export interface IconfontPreviewResult {
	fontName: string;
	css: string;
	codepoints: Record<string, string>;
	fileList: string[];
	warnings?: string[];
}

export async function previewIconfont(
	files: File[],
	options?: {fontName?: string; prefix?: string; startUnicode?: string},
	allowServer?: () => Promise<boolean>
) {
	const params = new URLSearchParams();
	if (options?.fontName) params.set("fontName", options.fontName);
	if (options?.prefix) params.set("prefix", options.prefix);
	if (options?.startUnicode) params.set("startUnicode", options.startUnicode);

	if (browserParsing()) {
		const result = await preview<AppClient.Result<IconfontPreviewResult> | null>({files, options: Object.fromEntries(params)}).catch(() => null);
		if (result) return result;
		if (!await allowServer?.()) throw Error("本地图标解析模块不可用，未上传文件");
	}
	const formData = new FormData();
	files.forEach((file) => formData.append("file", file));
	const query = params.toString();
	const url = `${BASE_URL}/preview${query ? `?${query}` : ""}`;

	// 勿手动设置 Content-Type，需由浏览器自动带上 boundary
	return axios.post<AppClient.Result<IconfontPreviewResult>>(url, formData, {
		timeout: 120000
	}).then((res) => res.data);
}

export async function downloadIconfontZip(
	files: File[],
	options?: {fontName?: string; prefix?: string; startUnicode?: string}
): Promise<{blob: Blob; filename: string}> {
	const formData = new FormData();
	files.forEach((file) => formData.append("file", file));

	const params = new URLSearchParams();
	if (options?.fontName) params.set("fontName", options.fontName);
	if (options?.prefix) params.set("prefix", options.prefix);
	if (options?.startUnicode) params.set("startUnicode", options.startUnicode);

	const query = params.toString();
	const url = `${BASE_URL}/build${query ? `?${query}` : ""}`;

	const res = await axios.post(url, formData, {
		responseType: "blob",
		timeout: 120000
	});

	const contentType = res.headers["content-type"] as string | undefined;
	if (contentType?.includes("application/json")) {
		const text = await (res.data as Blob).text();
		const json = JSON.parse(text) as AppClient.Result<null>;
		throw new Error(json.message || "生成 iconfont 失败");
	}

	const disposition = res.headers["content-disposition"] as string | undefined;
	let filename = `${options?.fontName || "iconfont"}.zip`;
	const match = disposition?.match(/filename="?([^"]+)"?/);
	if (match?.[1]) filename = match[1];

	return {blob: res.data, filename};
}

export type TextToSvgCanvasMode = "auto" | "fixed-height" | "fixed";
export type CanvasSizeRound = "exact" | "ceil";

export interface TextToSvgResult {
	svg: string;
	viewBox: string;
	width: number;
	height: number;
	pathWidth: number;
	pathHeight: number;
	scale?: number;
	canvasMode: TextToSvgCanvasMode;
	fontName: string;
	filename: string;
	hasDefaultFont: boolean;
}

export interface BundledFontItem {
	id: string;
	name: string;
	filename: string;
}

export interface BundledFontsResult {
	fonts: BundledFontItem[];
	defaultFontId: string | null;
}

export interface TextToSvgStatus {
	hasDefaultFont: boolean;
	defaultFontPath: string | null;
	fonts?: BundledFontItem[];
}

export function getBundledFonts() {
	return axios
		.get<AppClient.Result<BundledFontsResult>>(`${BASE_URL}/fonts`)
		.then((res) => res.data);
}

export function getTextToSvgStatus() {
	return axios
		.get<AppClient.Result<TextToSvgStatus>>(`${BASE_URL}/text-to-svg/status`)
		.then((res) => res.data);
}

export function convertTextToSvg(options: {
	text: string;
	fontSize?: number;
	fill?: string;
	canvasMode?: TextToSvgCanvasMode;
	width?: number;
	height?: number;
	fitInCanvas?: boolean;
	padding?: number;
	canvasSizeRound?: CanvasSizeRound;
	bundledFont?: string;
	fontFile?: File;
}) {
	const formData = new FormData();
	formData.append("text", options.text);
	if (options.fontSize != null) formData.append("fontSize", String(options.fontSize));
	if (options.fill) formData.append("fill", options.fill);
	if (options.canvasMode) formData.append("canvasMode", options.canvasMode);
	if (options.width != null) formData.append("width", String(options.width));
	if (options.height != null) formData.append("height", String(options.height));
	if (options.fitInCanvas != null) {
		formData.append("fitInCanvas", options.fitInCanvas ? "true" : "false");
	}
	if (options.padding != null) formData.append("padding", String(options.padding));
	if (options.canvasSizeRound) formData.append("canvasSizeRound", options.canvasSizeRound);
	if (options.bundledFont) formData.append("bundledFont", options.bundledFont);
	if (options.fontFile) formData.append("font", options.fontFile);

	return axios
		.post<AppClient.Result<TextToSvgResult>>(`${BASE_URL}/text-to-svg`, formData, {
			timeout: 120000
		})
		.then((res) => res.data);
}

export default {
	previewIconfont,
	downloadIconfontZip,
	getBundledFonts,
	getTextToSvgStatus,
	convertTextToSvg
};
