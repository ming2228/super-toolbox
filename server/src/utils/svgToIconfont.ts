import fs from "fs";
import path from "path";
import os from "os";
import {createReadStream} from "fs";
import {PassThrough} from "stream";
import {SVGIcons2SVGFontStream} from "svgicons2svgfont";
import svg2ttf from "svg2ttf";
import ttf2woff from "ttf2woff";
import ttf2woff2 from "ttf2woff2";
import archiver from "archiver";

export interface IconfontOptions {
	fontName?: string;
	startUnicode?: number;
	fontHeight?: number;
	normalize?: boolean;
	prefix?: string;
}

export interface IconfontBuildResult {
	fontName: string;
	files: Record<string, Buffer>;
	css: string;
	html: string;
	/** 图标文件名 → Unicode 十六进制（如 "e600"，对应 CSS \\e600） */
	codepoints: Record<string, string>;
	warnings: string[];
}

const DEFAULT_OPTIONS: Required<IconfontOptions> = {
	fontName: "iconfont",
	startUnicode: 0xe600,
	fontHeight: 1000,
	normalize: true,
	prefix: "icon"
};

function resolveOptions(options?: IconfontOptions): Required<IconfontOptions> {
	return {...DEFAULT_OPTIONS, ...options};
}

function toCssUnicode(code: number): string {
	return code.toString(16).padStart(4, "0");
}

/** SVG 是否包含 iconfont 可转换的图形（非 text/image） */
export function validateSvgContent(content: string, filename = "icon.svg"): void {
	const hasDrawable =
		/<path[\s/>]/i.test(content) ||
		/<circle[\s/>]/i.test(content) ||
		/<rect[\s/>]/i.test(content) ||
		/<polygon[\s/>]/i.test(content) ||
		/<polyline[\s/>]/i.test(content) ||
		/<ellipse[\s/>]/i.test(content) ||
		/<line[\s/>]/i.test(content);

	if (hasDrawable) return;

	if (/<text[\s/>]/i.test(content)) {
		throw new Error(
			`${filename}：不支持含 <text> 的 SVG，请在设计工具中将文字转为路径（转曲/轮廓化）后再上传`
		);
	}

	if (/<image[\s/>]/i.test(content)) {
		throw new Error(
			`${filename}：不支持嵌入位图的 SVG，请使用 path 矢量路径`
		);
	}

	throw new Error(
		`${filename}：未找到可转换的图形（需包含 path、circle、rect 等矢量元素）`
	);
}

function validateSvgFile(filePath: string): void {
	const content = fs.readFileSync(filePath, "utf-8");
	validateSvgContent(content, path.basename(filePath));
}

function validateSvgBuffer(buffer: Buffer, filename: string): void {
	validateSvgContent(buffer.toString("utf-8"), filename);
}

export function toFriendlyError(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	if (msg === "E_CONVERT_ERROR" || msg.includes("E_CONVERT_ERROR")) {
		return "woff2 转换失败：SVG 可能不含有效路径，请使用单色 path + fill 图标（避免 text、渐变、描边）";
	}
	return msg;
}

function buildCssWithFormats(
	fontName: string,
	prefix: string,
	entries: {name: string; code: number}[],
	formats: {woff2: boolean; woff: boolean}
): string {
	const fontUrl = (ext: string) => `url("${fontName}.${ext}")`;
	const srcList: string[] = [];
	if (formats.woff2) srcList.push(`${fontUrl("woff2")} format("woff2")`);
	if (formats.woff) srcList.push(`${fontUrl("woff")} format("woff")`);
	srcList.push(`${fontUrl("ttf")} format("truetype")`);

	const rules = entries.map(({name, code}) => {
		const hex = toCssUnicode(code);
		return `.${prefix}-${name}::before { content: "\\${hex}"; }`;
	}).join("\n");

	return `@font-face {
  font-family: "${fontName}";
  src: ${srcList.join(",\n       ")};
  font-display: swap;
}

.${fontName} {
  font-family: "${fontName}" !important;
  font-style: normal;
  font-weight: normal;
  line-height: 1;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

${rules}
`;
}

function convertTtfFormats(ttf: Buffer): {
	woff: Buffer;
	woff2: Buffer | null;
	warnings: string[];
} {
	const woff = Buffer.from(ttf2woff(ttf).buffer);
	const warnings: string[] = [];
	let woff2: Buffer | null = null;

	try {
		woff2 = ttf2woff2(ttf);
		if (!woff2?.length) {
			woff2 = null;
			warnings.push("woff2 转换结果为空，已跳过 woff2，仅生成 ttf/woff");
		}
	} catch {
		warnings.push(
			"woff2 转换失败（常见于空路径或复杂 SVG），已跳过 woff2，仅生成 ttf/woff"
		);
	}

	return {woff, woff2, warnings};
}

function collectSvgPaths(inputDir: string): string[] {
	return fs.readdirSync(inputDir)
		.filter((f) => f.toLowerCase().endsWith(".svg"))
		.sort((a, b) => a.localeCompare(b))
		.map((f) => path.join(inputDir, f));
}

function buildHtml(
	fontName: string,
	prefix: string,
	entries: {name: string; code: number}[]
): string {
	const items = entries.map(({name, code}) => {
		const hex = toCssUnicode(code);
		return `    <div class="icon-item">
      <i class="${fontName} ${prefix}-${name}"></i>
      <span class="name">${name}</span>
      <span class="code">\\${hex}</span>
    </div>`;
	}).join("\n");

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${fontName} preview</title>
  <link rel="stylesheet" href="${fontName}.css" />
  <style>
    body { font-family: sans-serif; background: #141414; color: #fff; padding: 24px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 16px; }
    .icon-item { background: #1f1f1f; border: 1px solid #303030; border-radius: 8px; padding: 16px; text-align: center; }
    .${fontName} { font-size: 32px; color: #1677ff; display: block; margin-bottom: 8px; }
    .name { display: block; font-size: 12px; margin-bottom: 4px; }
    .code { display: block; font-size: 11px; color: #888; font-family: monospace; }
  </style>
</head>
<body>
  <h1>${fontName}</h1>
  <div class="grid">
${items}
  </div>
</body>
</html>
`;
}

async function svgPathsToSvgFont(
	svgPaths: string[],
	entries: {name: string; code: number}[],
	options: Required<IconfontOptions>
): Promise<string> {
	return new Promise((resolve, reject) => {
		const fontStream = new SVGIcons2SVGFontStream({
			fontName: options.fontName,
			fontHeight: options.fontHeight,
			normalize: options.normalize,
			log: () => {
			}
		});

		let content = "";
		fontStream.on("data", (chunk: Buffer | string) => {
			content += chunk.toString();
		});
		fontStream.on("finish", () => resolve(content));
		fontStream.on("error", reject);

		const nameToCode = new Map(entries.map((e) => [e.name, e.code]));

		for (const filePath of svgPaths) {
			const name = path.basename(filePath, path.extname(filePath));
			const code = nameToCode.get(name);
			if (code === undefined) continue;

			const glyph = createReadStream(filePath) as ReturnType<typeof createReadStream> & {
				metadata: {unicode: string[]; name: string};
			};
			glyph.metadata = {
				unicode: [String.fromCodePoint(code)],
				name
			};
			fontStream.write(glyph);
		}

		fontStream.end();
	});
}

/**
 * 从 SVG 文件路径列表生成 iconfont 资源包
 */
export async function buildIconfontFromSvgPaths(
	svgPaths: string[],
	options?: IconfontOptions
): Promise<IconfontBuildResult> {
	const opts = resolveOptions(options);

	if (svgPaths.length === 0) {
		throw new Error("未找到任何 SVG 文件");
	}

	const sortedPaths = [...svgPaths].sort((a, b) =>
		path.basename(a).localeCompare(path.basename(b))
	);

	for (const filePath of sortedPaths) {
		validateSvgFile(filePath);
	}

	const entries = sortedPaths.map((filePath, index) => ({
		name: path.basename(filePath, path.extname(filePath)),
		code: opts.startUnicode + index
	}));

	const svgFont = await svgPathsToSvgFont(sortedPaths, entries, opts);
	const ttf = Buffer.from(svg2ttf(svgFont, {copyright: "node-tools"}).buffer);
	const {woff, woff2, warnings} = convertTtfFormats(ttf);

	const codepoints = Object.fromEntries(
		entries.map(({name, code}) => [name, toCssUnicode(code)])
	);

	const css = buildCssWithFormats(opts.fontName, opts.prefix, entries, {
		woff2: !!woff2,
		woff: true
	});
	const html = buildHtml(opts.fontName, opts.prefix, entries);

	const files: Record<string, Buffer> = {
		[`${opts.fontName}.svg`]: Buffer.from(svgFont, "utf-8"),
		[`${opts.fontName}.ttf`]: ttf,
		[`${opts.fontName}.woff`]: woff,
		[`${opts.fontName}.css`]: Buffer.from(css, "utf-8"),
		[`${opts.fontName}.html`]: Buffer.from(html, "utf-8"),
		[`${opts.fontName}.json`]: Buffer.from(
			JSON.stringify({
				fontName: opts.fontName,
				prefix: opts.prefix,
				codepoints,
				warnings
			}, null, 2),
			"utf-8"
		)
	};

	if (woff2) {
		files[`${opts.fontName}.woff2`] = woff2;
	}

	return {
		fontName: opts.fontName,
		files,
		css,
		html,
		codepoints,
		warnings
	};
}

/**
 * 从目录读取所有 .svg 并生成 iconfont
 */
export async function buildIconfontFromDirectory(
	inputDir: string,
	options?: IconfontOptions
): Promise<IconfontBuildResult> {
	const resolved = path.resolve(inputDir);
	if (!fs.existsSync(resolved)) {
		throw new Error(`输入目录不存在: ${resolved}`);
	}

	const svgPaths = collectSvgPaths(resolved);
	return buildIconfontFromSvgPaths(svgPaths, options);
}

/**
 * 将内存中的 SVG 写入临时目录后构建（用于 API 上传）
 */
export async function buildIconfontFromUploads(
	uploads: {filename: string; buffer: Buffer}[],
	options?: IconfontOptions
): Promise<IconfontBuildResult> {
	if (uploads.length === 0) {
		throw new Error("请至少上传一个 SVG 文件");
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iconfont-"));

	try {
		const svgPaths: string[] = [];

		for (const file of uploads) {
			if (!file.filename.toLowerCase().endsWith(".svg")) {
				throw new Error(`不支持的文件类型: ${file.filename}，仅支持 .svg`);
			}
			const safeName = path.basename(file.filename);
			validateSvgBuffer(file.buffer, safeName);
			const dest = path.join(tmpDir, safeName);
			fs.writeFileSync(dest, file.buffer);
			svgPaths.push(dest);
		}

		return await buildIconfontFromSvgPaths(svgPaths, options);
	} finally {
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
}

/**
 * 将生成结果写入输出目录
 */
export function writeIconfontToDirectory(
	result: IconfontBuildResult,
	outputDir: string
): void {
	const resolved = path.resolve(outputDir);
	fs.mkdirSync(resolved, {recursive: true});

	for (const [filename, buffer] of Object.entries(result.files)) {
		fs.writeFileSync(path.join(resolved, filename), buffer);
	}
}

/**
 * 将 iconfont 文件打包为 zip Buffer
 */
export function zipIconfontFiles(files: Record<string, Buffer>): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const archive = archiver("zip", {zlib: {level: 9}});
		const output = new PassThrough();
		const chunks: Buffer[] = [];

		output.on("data", (chunk: Buffer) => chunks.push(chunk));
		output.on("end", () => resolve(Buffer.concat(chunks)));
		output.on("error", reject);
		archive.on("error", reject);

		archive.pipe(output);

		for (const [name, buffer] of Object.entries(files)) {
			archive.append(buffer, {name});
		}

		archive.finalize();
	});
}
