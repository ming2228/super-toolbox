import luaWasmUrl from "wasmoon/dist/glue.wasm?url";
import {LuaFactory} from "wasmoon";
import {runLua} from "./luaRuntime.ts";

export function luaScript(code:string, source:string, logs:string[]) {
	return runLua(new LuaFactory(new URL(luaWasmUrl, import.meta.url).href), code, source, logs);
}
