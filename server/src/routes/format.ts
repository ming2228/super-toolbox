import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result";

export async function formatRoutes(fastify: FastifyInstance) {
  // JSON 格式化
  fastify.post("/jsonFormat", async (request, reply) => {
    const {input, space} = request.body as { input: string, space?: number };
    try {
      const indent = typeof space === "number" && space >= 0 ? space : 2;
      return Result.ok(JSON.stringify(JSON.parse(input), null, indent));
    } catch (e) {
      return Result.errorMsg("Invalid JSON");
    }
  });

  // Base64 编码
  fastify.post("/base64Encode", async (request, reply) => {
    const {input} = request.body as { input: string };
    const encoded = Buffer.from(input).toString("base64");
    return Result.ok(encoded);
  });

  // Base64 解码
  fastify.post("/base64Decode", async (request, reply) => {
    const {input} = request.body as { input: string };

    try {
      const decoded = Buffer.from(input, "base64").toString("utf-8");
      return Result.ok(decoded);
    } catch (e) {
      return Result.errorMsg("Invalid Base64");
    }
  });

  // 时间戳转换
  fastify.post("/timestamp", async (request, reply) => {
    const {input} = request.body as { input: string };
    const ts = parseInt(input);

    if (isNaN(ts)) {
      return Result.errorMsg("Invalid timestamp");
    }

    const date = new Date((ts + "").length > 10 ? ts : ts * 1000);

    return Result.ok({
      iso: date.toISOString(),
      local: date.toLocaleString("zh-CN")
    });
  });
}