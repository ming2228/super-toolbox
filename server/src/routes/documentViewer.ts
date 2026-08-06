import type {FastifyInstance} from "fastify";
import WordExtractor from "word-extractor";
import {Result} from "../entity/Result.js";

const extractor = new WordExtractor();

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** word-extractor 返回纯文本，转成可预览的简单 HTML */
function textToHtml(text: string): string {
	const paragraphs = text
		.split(/\r?\n\r?\n/)
		.map((p) => p.trim())
		.filter(Boolean);

	if (paragraphs.length === 0) {
		return "<p></p>";
	}

	return paragraphs
		.map((p) => `<p>${escapeHtml(p).replace(/\r?\n/g, "<br/>")}</p>`)
		.join("\n");
}

function isDocFilename(filename: string): boolean {
	const lower = filename.toLowerCase();
	return lower.endsWith(".doc") && !lower.endsWith(".docx");
}

export async function documentViewerRoutes(fastify: FastifyInstance) {
	fastify.post("/doc-to-html", async (request) => {
		const data = await request.file();
		if (!data) {
			return Result.errorMsg("请上传 .doc 文件");
		}

		if (!isDocFilename(data.filename)) {
			return Result.errorMsg("仅支持 .doc 格式（DOCX 请在前端直接预览）");
		}

		try {
			const buffer = await data.toBuffer();
			const doc = await extractor.extract(buffer);
			const body = doc.getBody() || "";
			const headers = doc.getHeaders({includeFooters: true}) || "";
			const parts = [headers.trim(), body.trim()].filter(Boolean);
			const html = textToHtml(parts.join("\n\n"));
			return Result.ok({html, filename: data.filename});
		} catch (err) {
			const message = err instanceof Error ? err.message : "DOC 转换失败";
			return Result.errorMsg(message);
		}
	});
}
