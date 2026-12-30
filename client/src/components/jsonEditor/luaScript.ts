import luaWasmUrl from "wasmoon/dist/glue.wasm?url";
import {LuaFactory} from "wasmoon";
import {runLua} from "./luaRuntime.ts";

export function luaScript(code:string, source:string, logs:string[]) {
	return luaSession()(code,source,logs);
}

export function luaSession() {
	// runLua opens and closes a fresh Lua state for each batch.
	const factory = new LuaFactory(new URL(luaWasmUrl, import.meta.url).href);
	return (code:string, source:string, logs:string[] = []) => runLua(factory,code,source,logs);
}
