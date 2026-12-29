import {build} from "esbuild";
import {readFile, writeFile} from "node:fs/promises";
import {join, dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {precisionBundle} from "../../client/src/components/jsonEditor/precisionBundle.mjs";

const file = name => fileURLToPath(new URL(name, import.meta.url));
const precision = precisionBundle();
await build({
    entryPoints: [file("mcp-runtime.js")],
    outfile: process.argv[2],
    bundle: true, format: "cjs", platform: "node", target: "node18",
    nodePaths: [file("../../client/node_modules")],
    minify: true,
    // Do not resolve optional compiler plugins or source-map support from
    // node_modules in an ancestor of the temporary execution directory.
    banner: {js:`const loadBuiltin = require, {isBuiltin} = require("node:module");
require = id => {
    if (!isBuiltin(id)) throw Error("External module disabled");
    return loadBuiltin(id);
};`},
    loader: {".wasm":"binary"},
    define: {"import.meta.url": "undefined"},
    plugins: [{
        name: "embed-precision",
        setup(b) {
            b.onLoad({filter:/precisionBundle\.mjs$/}, () => ({
                contents: "export const precisionBundle = () => " + JSON.stringify(precision)
            }));
        }
    }]
});

// The native worker has no module loader. Bundle the same precision installer
// and dayjs as the browser, followed by a private transform runner.
const runner = await readFile(file("mcp-quickjs.js"), "utf8");
await writeFile(join(dirname(process.argv[2]), "mcp-quickjs.js"), precision + "\n" + runner);

import {execFileSync} from "node:child_process";
for (const name of ["lua","wasi"]) {
    execFileSync(process.execPath,[file("build-"+name+".mjs"),join(dirname(process.argv[2]), name+".js")],{stdio:"inherit"});
}
await build({
    entryPoints:[file("mcp-typescript.js")],
    outfile:join(dirname(process.argv[2]),"typescript.js"),
    bundle:true,format:"iife",platform:"browser",target:"es2021",
    minify:true, nodePaths:[file("../../client/node_modules")],
    define:{"process":"undefined"}
});
