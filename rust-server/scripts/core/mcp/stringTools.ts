import {randomUUID} from "../../storage/native.js";
import {z} from "zod";
import {decimal} from "../../../../shared/precision.ts";
import {nextSnowflakeId} from "../utils/snowflake.js";
import {decodeBase64, encodeBase64, formatJsonText} from "../../storage/native.js";
import {dateFromTimeText, dateFromTimestamp} from "../utils/stringToolsTime.js";
import type {RegisterMcpTool} from "./tools.js";

export function registerStringTools(tool: RegisterMcpTool) {
	const inputText = z.string().max(64_000);
	const unit = z.enum(["ms", "s"]);
	const operand = z.string().max(4096).regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
	tool("strings", "string_decimal", "高精度十进制运算。左右操作数和结果均为字符串，运算保留 80 位有效数字，cmp 返回 -1、0 或 1。",
		z.object({left:operand, right:operand, operation:z.enum(["plus","minus","times","div","mod","cmp"])}),
		({left,right,operation}) => {
			const value = decimal(left)[operation](decimal(right));
			if (typeof value !== "number" && !value.isFinite()) throw Error("运算结果非有限数字");
			return {value:String(value)};
		});
	tool("strings", "string_json_format", "格式化 JSON。space=0 时压缩。",
		z.object({input: inputText, space: z.number().int().min(0).max(10).default(2)}),
		({input, space}) => ({text: formatJsonText(input, space)}));
	tool("strings", "string_base64", "将 UTF-8 文本转为 Base64，或将 Base64 解码为 UTF-8。",
		z.object({input: inputText, operation: z.enum(["encode", "decode"])}),
		({input, operation}) => ({text: operation === "encode" ? encodeBase64(input) : decodeBase64(input)}));
	tool("strings", "string_timestamp_to_time", "把秒或毫秒时间戳转成 ISO 时间和服务端本地时间。",
		z.object({input: z.union([z.string().max(32), z.number().int()]), unit}),
		({input, unit}) => {
			const date = dateFromTimestamp(input, unit);
			if (!date) throw new Error("时间戳无效");
			return {iso: date.toISOString(), local: date.toLocaleString("zh-CN")};
		});
	tool("strings", "string_time_to_timestamp", "将时间转为秒或毫秒时间戳，未带时区时按服务端本地时间解析。",
		z.object({input: z.string().min(1).max(64), unit: unit.default("ms")}),
		({input, unit}) => {
			const date = dateFromTimeText(input);
			if (!date) throw new Error("时间格式无效或日期不存在");
			return {timestamp: String(unit === "ms" ? date.getTime() : Math.floor(date.getTime() / 1000)), unit};
		});
	tool("strings", "string_generate_id", "生成 UUID 或雪花 ID。",
		z.object({type: z.enum(["uuid", "snowflake"])}),
		({type}) => ({id: type === "uuid" ? randomUUID() : nextSnowflakeId()}));
}
