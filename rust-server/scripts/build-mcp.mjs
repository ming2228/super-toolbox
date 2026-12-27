import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import {precisionBundle} from "../../client/src/components/jsonEditor/precisionBundle.mjs";

const file = name => fileURLToPath(new URL(name, import.meta.url));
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
                contents: "export const precisionBundle = () => " + JSON.stringify(precisionBundle())
            }));
        }
    }]
});
