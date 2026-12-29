import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import {basename} from "node:path";

const file = name => fileURLToPath(new URL(name,import.meta.url));

// Use the browser's pinned sizes, filenames and digests. The first line is
// also read by Rust before opening a cache file or creating a guest context.
const module = await build({
    entryPoints:[file("../../client/src/components/jsonEditor/scriptRuntimes.ts")],
    bundle:true,write:false,platform:"node",format:"esm",target:"node18"
});
const {runtimes} = await import("data:text/javascript;base64,"+Buffer.from(module.outputFiles[0].contents).toString("base64"));
const metadata = Object.fromEntries(Object.entries(runtimes).map(([name,{url,size,hash}])=>
    [name,{url,file:basename(new URL(url).pathname),size,hash}]));
await build({
    entryPoints:[file("mcp-wasi.js")],
    bundle:true,format:"iife",platform:"neutral",target:"es2021",
    mainFields:["main"],conditions:["import"],
    banner:{js:"//"+JSON.stringify(metadata)},outfile:process.argv[2]
});
