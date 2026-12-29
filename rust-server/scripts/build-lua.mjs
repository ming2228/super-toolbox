import {build} from "esbuild";
import {readFile} from "node:fs/promises";
import {dirname} from "node:path";
import {fileURLToPath} from "node:url";

const file = name => fileURLToPath(new URL(name, import.meta.url));

// Wasmoon's Emscripten build expects a browser or Node. These bindings
// are private to its module. It can load exactly one embedded image.
const environment = `
const glue = require("./glue.wasm");
const window = {}, location = {href:"embedded:/"};
let console = {log(){}, warn(){}, error(){}};
const performance = {now: () => Date.now()};
const setInterval = () => 0, clearInterval = () => {};
const XMLHttpRequest = class {
    open(method, url) {
        if (method !== "GET" || url !== "glue.wasm") throw Error("Lua 模块路径无效");
    }
    send() {
        this.status = 200;
        this.response = glue.buffer;
        this.onload();
    }
};
// JSC drains microtasks between evaluations but has no browser event
// loop to dispatch asynchronous compilation completions.
const WebAssembly = Object.create(globalThis.WebAssembly);
WebAssembly.instantiate = (bytes, imports) => {
    const module = new WebAssembly.Module(bytes);
    return Promise.resolve({module, instance:new WebAssembly.Instance(module, imports)});
};
`;

await build({
    entryPoints:[file("mcp-lua.js")],
    outfile:process.argv[2],
    bundle:true, format:"iife", platform:"browser", target:"es2020",
    nodePaths:[file("../../client/node_modules")],
    minify:true,
    // JSC sets Error.line on every JS exception. Keep the explicit Lua
    // transform line in a separate property across both bundled modules.
    mangleProps:/^line$/, mangleCache:{line:"__luaSourceLine"},
    loader:{".wasm":"binary"},
    define:{process:"undefined", fetch:"undefined", document:"undefined", TextDecoder:"undefined"},
    plugins:[{
        name:"embedded-wasmoon",
        setup(b){
            b.onResolve({filter:/^(module|url)$/}, ({path}) => ({path, namespace:"disabled"}));
            b.onLoad({filter:/.*/,namespace:"disabled"}, () => ({contents:"throw Error(\"Node 模块不可用\")"}));
            b.onLoad({filter:/[\\/]wasmoon[\\/]dist[\\/]index\.js$/},async ({path}) => ({
                contents:environment + await readFile(path,"utf8"),
                resolveDir:dirname(path)
            }));
        }
    }]
});
