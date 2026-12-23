import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {fileURLToPath} from "node:url";
const file = name => fileURLToPath(new URL(name, import.meta.url));
await build({
    entryPoints: [file("engine.js")],
    outfile: process.argv[2],
    bundle: true, format: "iife", platform: "neutral", target: "es2022",
    define: {"import.meta.url": "undefined"}, mainFields: ["main"],
    plugins: [{
        name: "quickjs-host",
        setup(b) {
            b.onResolve({filter: /\/storage\/jobs\.js$/}, () => ({path: file("script.js")}));
            b.onResolve({filter: /\/httpClientStore\.js$/}, () => ({path: file("store.js")}));
        }
    }]
});

// Storage is a separate, trusted runtime. It never evaluates request scripts.
await build({
    entryPoints: [file("storage/main.js")],
    define: {__SERVER_VERSION__: JSON.stringify((await readFile(file("../Cargo.toml"), "utf8")).match(/^version\s*=\s*"([^"]+)"/m)[1])},
    outfile: process.argv[2].replace(/http\.js$/, "storage.js"),
    bundle: true, format: "iife", platform:"neutral", target:"es2022",
    mainFields:["main"], conditions:["import"]
});
await build({
    entryPoints:[file("images.js")],outfile:process.argv[2].replace(/http\.js$/,"images.js"),
    bundle:true,format:"iife",platform:"neutral",target:"es2022"
});
await build({
    entryPoints:[file("fonts.ts")],outfile:process.argv[2].replace(/http\.js$/,"fonts.js"),
    bundle:true,format:"iife",platform:"neutral",mainFields:["main"],target:"es2022"
});
