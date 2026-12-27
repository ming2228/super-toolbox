import {formatPreview} from "./previewFormat.ts";
import type {WorkerInput, ScriptOutcome} from "./scriptEngine.ts";

async function execute(input:WorkerInput):Promise<ScriptOutcome> {
	const logs:string[] = [];
	try {
		if ("formatOnly" in input) return {result:formatPreview(input.source),logs};
		const {code,source} = input;
		// Validate syntax only. Each target receives the original number tokens.
		if ("bytes" in input) JSON.parse(source);
		let result:string;
		if ("bytes" in input) {
			const {loadProgram, wasiScript} = await import("./wasiScript.ts");
			result = wasiScript(await loadProgram(input.language), input.bytes,code,source,logs);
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
