import {runtimeBytes} from "../components/jsonEditor/scriptRuntimes.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";

export async function sandbox(lang:PipelineSpec["lang"]) {
	if (lang === "javascript" || lang === "typescript") {
		const {quickSession} = await import("../components/jsonEditor/quickScript.ts");
		return quickSession(lang);
	}
	if (lang === "lua") {
		const {luaSession} = await import("../components/jsonEditor/luaScript.ts");
		return luaSession();
	}
	const {loadProgram,wasiSession} = await import("../components/jsonEditor/wasiScript.ts");
	const program = await loadProgram(lang);
	const bytes = await runtimeBytes(lang);
	return wasiSession(program,bytes);
}
