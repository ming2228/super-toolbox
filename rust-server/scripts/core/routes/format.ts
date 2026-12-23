import {randomUUID} from "../../storage/native.js";
import type {Router} from "../router.js";
import {Result} from "../entity/Result.js";
import {nextSnowflakeId} from "../utils/snowflake.js";
import {dateFromTimeText, dateFromTimestamp} from "../utils/stringToolsTime.js";
import {decodeBase64, encodeBase64, formatJsonText} from "../../storage/native.js";

export async function formatRoutes(router: Router) {
  // JSON 格式化
  router.post("/jsonFormat", async (request, reply) => {
    const {input, space} = request.body as { input: string, space?: number };
    try {
      return Result.ok(formatJsonText(input, space));
    } catch (e) {
      return Result.errorMsg("Invalid JSON");
    }
  });

  // Base64 编码
  router.post("/base64Encode", async (request, reply) => {
    const {input} = request.body as { input: string };
    return Result.ok(encodeBase64(input));
  });

  // Base64 解码
  router.post("/base64Decode", async (request, reply) => {
    const {input} = request.body as { input: string };

    try {
      return Result.ok(decodeBase64(input));
    } catch (e) {
      return Result.errorMsg("Invalid Base64");
    }
  });

  router.post<{Body: {input?: unknown; unit?: unknown}}>("/timestamp", async (request) => {
    const {input, unit} = request.body ?? {};
    if (unit !== undefined && unit !== "ms" && unit !== "s") return Result.error(400, "请选择毫秒或秒");
    const date = dateFromTimestamp(input, unit);
    if (!date) return Result.error(400, "请输入有效的整数时间戳，并检查所选单位");
    return Result.ok({
      iso: date.toISOString(),
      local: date.toLocaleString("zh-CN")
    });
  });

  router.post<{Body: {input?: unknown; unit?: unknown}}>("/timeToTimestamp", async (request) => {
    const {input, unit = "ms"} = request.body ?? {};
    if (unit !== "ms" && unit !== "s") return Result.error(400, "请选择毫秒或秒");
    const date = typeof input === "string" ? dateFromTimeText(input) : null;
    if (!date) return Result.error(400, "时间格式无效或日期不存在");
    const milliseconds = date.getTime();
    return Result.ok(String(unit === "ms" ? milliseconds : Math.floor(milliseconds / 1000)));
  });

  router.post("/snowflake", async () => Result.ok(nextSnowflakeId()));
  router.post("/uuid", async () => Result.ok(randomUUID()));
}
