import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import {
	buildIconfontFromUploads,
	toFriendlyError,
	zipIconfontFiles,
	type IconfontOptions
} from "../utils/svgToIconfont.js";
import {listBundledFonts} from "../utils/bundledFonts.js";
import {getDefaultFontPath, loadBundledFontByName, textToSvg} from "../utils/textToSvg.js";

export async function iconfontRoutes(fastify: FastifyInstance) {
	// 上传 SVG 批量生成 iconfont，返回 zip
	fastify.post("/build", async (request, reply) => {
		const parts = request.files();
		const uploads: {filename: string; buffer: Buffer}[] = [];

		for await (const part of parts) {
			if (part.type !== "file") continue;
			const buffer = await part.toBuffer();
			uploads.push({
				filename: part.filename,
				buffer
			});
		}

		if (uploads.length === 0) {
			return Result.errorMsg("请上传至少一个 .svg 文件");
		}

		const query = request.query as Record<string, string | undefined>;
		const options: IconfontOptions = {
			fontName: query.fontName || "iconfont",
			prefix: query.prefix || "icon",
			startUnicode: query.startUnicode
				? parseInt(query.startUnicode, 16)
				: 0xe600,
			fontHeight: query.fontHeight ? parseInt(query.fontHeight, 10) : 1000,
			normalize: query.normalize !== "false"
		};

		try {
			const result = await buildIconfontFromUploads(uploads, options);
			const zip = await zipIconfontFiles(result.files);

			return reply
				.header("Content-Type", "application/zip")
				.header(
					"Content-Disposition",
					`attachment; filename="${result.fontName}.zip"`
				)
				.send(zip);
		} catch (err) {
			return Result.errorMsg(toFriendlyError(err));
		}
	});

	// 预览：返回 CSS 与码点映射（不下载 zip）
	fastify.post("/preview", async (request, reply) => {
		const parts = request.files();
		const uploads: {filename: string; buffer: Buffer}[] = [];

		for await (const part of parts) {
			if (part.type !== "file") continue;
			uploads.push({
				filename: part.filename,
				buffer: await part.toBuffer()
			});
		}

		if (uploads.length === 0) {
			return Result.errorMsg("请上传至少一个 .svg 文件");
		}

		const query = request.query as Record<string, string | undefined>;
		const options: IconfontOptions = {
			fontName: query.fontName || "iconfont",
			prefix: query.prefix || "icon",
			startUnicode: query.startUnicode
				? parseInt(query.startUnicode, 16)
				: 0xe600
		};

		try {
			const result = await buildIconfontFromUploads(uploads, options);
			return Result.ok({
				fontName: result.fontName,
				css: result.css,
				codepoints: result.codepoints,
				fileList: Object.keys(result.files),
				warnings: result.warnings
			});
		} catch (err) {
			return Result.errorMsg(toFriendlyError(err));
		}
	});

	// 中文/文字 → SVG path（opentype.js）
	fastify.post("/text-to-svg", async (request) => {
		let text = "";
		let fontSize = 72;
		let fill = "#333333";
		let canvasMode: "auto" | "fixed-height" | "fixed" = "auto";
		let width: number | undefined;
		let height: number | undefined;
		let fitInCanvas = true;
		let padding = 0;
		let canvasSizeRound: "exact" | "ceil" = "ceil";
		let fontBuffer: Buffer | undefined;
		let bundledFont = "";

		const parts = request.parts();
		for await (const part of parts) {
			if (part.type === "file") {
				if (part.fieldname === "font" || part.fieldname === "fontFile") {
					fontBuffer = await part.toBuffer();
				}
				continue;
			}
			const value = String(part.value ?? "");
			switch (part.fieldname) {
				case "bundledFont":
					bundledFont = value;
					break;
				case "text":
					text = value;
					break;
				case "fontSize":
					fontSize = parseInt(value, 10) || 72;
					break;
				case "fill":
					fill = value || "#333333";
					break;
				case "canvasMode":
					if (value === "fixed" || value === "auto" || value === "fixed-height") {
						canvasMode = value;
					}
					break;
				case "canvasSizeRound":
					if (value === "ceil" || value === "exact") canvasSizeRound = value;
					break;
				case "width":
					width = parseInt(value, 10);
					break;
				case "height":
					height = parseInt(value, 10);
					break;
				case "fitInCanvas":
					fitInCanvas = value !== "false" && value !== "0";
					break;
				case "padding":
					padding = parseFloat(value) || 0;
					break;
				default:
					break;
			}
		}

		try {
			let fontSource: Buffer | string | undefined = fontBuffer;
			if (!fontBuffer && bundledFont) {
				fontSource = loadBundledFontByName(bundledFont);
			}

			const result = textToSvg(fontSource, {
				text,
				fontSize,
				fill,
				canvasMode,
				width: Number.isFinite(width) ? width : undefined,
				height: Number.isFinite(height) ? height : undefined,
				fitInCanvas,
				padding,
				canvasSizeRound
			});

			return Result.ok({
				svg: result.svg,
				viewBox: result.viewBox,
				width: result.width,
				height: result.height,
				pathWidth: result.pathWidth,
				pathHeight: result.pathHeight,
				scale: result.scale,
				canvasMode: result.canvasMode,
				fontName: result.fontName,
				filename: "text-icon.svg",
				hasDefaultFont: !!getDefaultFontPath()
			});
		} catch (err) {
			return Result.errorMsg(toFriendlyError(err));
		}
	});

	// 内置字体列表（server/src/assets/fonts）；HTTP 见 /assets/fonts/
	fastify.get("/fonts", async () => {
		const fonts = listBundledFonts();
		const defaultFont = getDefaultFontPath();
		return Result.ok({
			fonts,
			defaultFontId: fonts.find((f) => defaultFont?.endsWith(f.filename))?.id ?? null,
			fontsDir: "server/src/assets/fonts",
			assetsUrlPrefix: "/assets"
		});
	});

	// 是否已配置默认字体（兼容旧接口）
	fastify.get("/text-to-svg/status", async () => {
		const fonts = listBundledFonts();
		const defaultFont = getDefaultFontPath();
		return Result.ok({
			hasDefaultFont: fonts.length > 0 || !!defaultFont,
			defaultFontPath: defaultFont,
			fonts
		});
	});
}
