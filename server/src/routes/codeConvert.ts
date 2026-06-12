import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import {javaSourcesToDts, type JavaSourceInput} from "../utils/javaToDts.js";

export async function codeConvertRoutes(fastify: FastifyInstance) {
	fastify.post("/javaToDts", async (request) => {
		const body = request.body as {sources?: JavaSourceInput[]};
		const sources = body?.sources;

		if (!Array.isArray(sources) || sources.length === 0) {
			return Result.errorMsg("请提供至少一段 Java 代码或文件内容");
		}

		const normalized = sources
			.map((s, i) => ({
				name: s.name || `input-${i + 1}.java`,
				content: typeof s.content === "string" ? s.content : ""
			}))
			.filter((s) => s.content.trim().length > 0);

		if (!normalized.length) {
			return Result.errorMsg("Java 内容为空");
		}

		const {dts, errors} = javaSourcesToDts(normalized);
		return Result.ok({dts, errors});
	});
}
