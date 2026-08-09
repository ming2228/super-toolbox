import type {FastifyInstance} from "fastify";
import WordExtractor from "word-extractor";
import {Result} from "../entity/Result.js";
import {
	getDocumentProgress,
	isValidContentMd5,
	upsertDocumentProgress,
	type DocumentDocType
} from "../utils/documentProgressStore.js";

const extractor = new WordExtractor();
const DOC_TYPES = new Set<DocumentDocType>(["pdf", "docx", "doc"]);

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

	/** 按文件内容 MD5 读取阅读进度 */
	fastify.get<{Params: {contentMd5: string}}>("/progress/:contentMd5", async (request) => {
		const md5 = (request.params.contentMd5 || "").toLowerCase();
		if (!isValidContentMd5(md5)) {
			return Result.errorMsg("无效的 contentMd5");
		}
		const progress = getDocumentProgress(md5);
		return Result.ok(progress);
	});

	/** 保存 / 更新阅读进度 */
	fastify.post<{
		Body: {
			contentMd5?: string;
			fileName?: string;
			docType?: string;
			pageNumber?: number;
			numPages?: number;
			zoom?: number;
			scrollRatio?: number;
		};
	}>("/progress", async (request) => {
		const body = request.body || {};
		const md5 = (body.contentMd5 || "").toLowerCase();
		if (!isValidContentMd5(md5)) {
			return Result.errorMsg("无效的 contentMd5");
		}
		const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
		if (!fileName) {
			return Result.errorMsg("fileName 不能为空");
		}
		const docType = body.docType as DocumentDocType;
		if (!DOC_TYPES.has(docType)) {
			return Result.errorMsg("docType 须为 pdf / docx / doc");
		}

		try {
			const progress = upsertDocumentProgress({
				contentMd5: md5,
				fileName,
				docType,
				pageNumber: body.pageNumber,
				numPages: body.numPages,
				zoom: body.zoom,
				scrollRatio: body.scrollRatio
			});
			return Result.ok(progress);
		} catch (err) {
			const message = err instanceof Error ? err.message : "保存进度失败";
			return Result.errorMsg(message);
		}
	});
}
