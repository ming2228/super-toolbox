import {LuaFactory} from "wasmoon";
import {runLua} from "../../client/src/components/jsonEditor/luaRuntime.ts";

// Only trusted JS is evaluated. The shared runner passes the transform as
// text to Lua's restricted environment, with proxy/object injection disabled.
async function execute(code, source) {
    JSON.parse(source);
    const logs = [];
    const result = await runLua(new LuaFactory("glue.wasm"), code, source, logs);
    if (result.length > 16 * 1024 * 1024) throw Error("脚本结果过大");
    JSON.parse(result);
    return {result, logs};
}

const runLuaTransform = (code, source) => execute(code, source).then(
    result => JSON.stringify(result),
    error => JSON.stringify({error:(error?.line ? "第 " + error.line + " 行 " : "") +
        String(error?.message || "脚本执行失败").slice(0,3000)})
);

runLuaTransform(globalThis.luaCode, globalThis.luaSource)
    .then(reply => { globalThis.luaReply = reply; });
