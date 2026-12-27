import {formatPreview} from "./previewFormat.ts";
import type {WorkerInput, ScriptOutcome} from "./scriptEngine.ts";

async function execute(input:WorkerInput):Promise<ScriptOutcome> {
	const logs:string[] = [];
	try {
		if ("formatOnly" in input) return {result:formatPreview(input.source),logs};
		const {language,code,source} = input;
		// JS and Lua parse into doubles. PHP also falls back to doubles beyond
		// its integer range. Never silently round an order ID before the script.
		if (language === "ruby" || language === "python") JSON.parse(source);
		else JSON.parse(source, (_, value) => {
			if (typeof value === "number" && (!Number.isFinite(value) ||
				(Number.isInteger(value) && !Number.isSafeInteger(value)))) {
				throw Error("源数据包含超出安全范围的数字。请将长 ID 写成字符串，或改用 Python / Ruby 处理大整数。");
			}
			return value;
		});
		let result:string;
		if ("bytes" in input) {
			const {wasiScript} = await import("./wasiScript.ts");
			result = wasiScript(input.language, input.bytes,code,source,logs);
		} else if (input.language === "lua") {
			const {luaScript} = await import("./luaScript.ts");
			result = await luaScript(code,source,logs);
		} else {
			const {quickScript} = await import("./quickScript.ts");
			result = await quickScript(input.language,code,source,logs);
		}
		if (result.length > 16 * 1024 * 1024) throw Error("结果过大，请减少返回的字段或条数");
		JSON.parse(result);
		return {result:formatPreview(result),logs};
	} catch (reason) {
		const error = reason as Error & {line?:number};
		return {error:error?.message || "脚本执行失败",line:error?.line,logs};
	}
}
self.onmessage = async ({data}:MessageEvent<WorkerInput>) => self.postMessage(await execute(data));
