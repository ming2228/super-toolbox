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

const app = JSON.parse(await readFile(file("../../app-client/src-tauri/tauri.conf.json"), "utf8"));
const serverInfo = {
    name: process.env.SUPER_TOOLBOX_PRODUCT_NAME || app.productName,
    version: process.env.SUPER_TOOLBOX_DISPLAY_VERSION || app.version
};

// Storage is a separate, trusted runtime. It never evaluates request scripts.
await build({
    entryPoints: [file("storage/main.js")],
    define: {__MCP_SERVER_INFO__: JSON.stringify(serverInfo)},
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
