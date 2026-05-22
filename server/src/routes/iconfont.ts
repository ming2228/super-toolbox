import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import {
	buildIconfontFromUploads,
	toFriendlyError,
	zipIconfontFiles,
	type IconfontOptions
} from "../utils/svgToIconfont.js";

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
}
