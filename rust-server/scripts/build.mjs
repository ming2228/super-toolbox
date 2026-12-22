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
            b.onResolve({filter: /\/httpClientScript\.js$/}, () => ({path: file("script.js")}));
            b.onResolve({filter: /\/httpClientStore\.js$/}, () => ({path: file("store.js")}));
            // The shared mock adapter uses createRequire only for better-mock.
            b.onResolve({filter: /^node:module$/}, () => ({path: file("mock.js")}));
        }
    }]
});

// Storage is a separate, trusted runtime. It never evaluates request scripts.
await build({
    entryPoints: [file("storage/main.js")],
    define: {__SERVER_VERSION__: JSON.stringify((await readFile(file("../Cargo.toml"), "utf8")).match(/^version\s*=\s*"([^"]+)"/m)[1])},
    outfile: process.argv[2].replace(/http\.js$/, "storage.js"),
    bundle: true, format: "iife", platform:"neutral", target:"es2022",
    mainFields:["main"], conditions:["import"],
    plugins:[{name:"storage-host",setup(b){
        b.onResolve({filter:/^(git-host|isomorphic-git|(?:node:)?(?:child_process|util|fs|path|os|crypto))$/},({importer})=>{
            if(/[/\\]utils[/\\]git[/\\]/.test(importer))return {path:file("storage/git.js")};
        });
        b.onLoad({filter:/[/\\]utils[/\\]git[/\\].*\.ts$/},async({path})=>({
            loader:"ts",contents:'import {Buffer,TextDecoder} from "git-host";\n'+await readFile(path,"utf8")
        }));
        // Retain the original MCP schemas and directory authorization. The
        // filesystem scan runs in Rust instead of spawning a Node Worker.
        b.onLoad({filter:/[/\\]mcp[/\\]logTools\.ts$/},async({path})=>{
            const source=(await readFile(path,"utf8"))
                .replace("日志目录未授权，请先在 MCP 设置中添加目录","目录未授权，请由 root 在服务端设置中添加授权访问目录")
                .replace("列出 MCP 设置中授权的日志目录 ID 和名称。","列出服务端设置中的授权访问目录 ID 和名称。");
            const start=source.indexOf("if (activeWorkers >=");
            const end=source.indexOf("function timeWindow(");
            if(start<0||end<start)throw Error("logTools adapter needs updating");
            return {loader:"ts",contents:source.slice(0,start).replace(/import .*node:worker_threads.*\n/,"")+
                'const result=JSON.parse(host.logs(JSON.stringify({root:root.path,path,operation,options})));if(result.error)throw Error(result.error);return result.value;}\n'+source.slice(end)};
        });
        b.onLoad({filter:/httpClientLoopEngine\.ts$/},async({path})=>{
            const source=await readFile(path,"utf8");
            const marker="run.done = Promise.resolve().then(() => execute(run));";
            if(!source.includes(marker))throw Error("loop file cleanup adapter needs updating");
            return {loader:"ts",contents:source.replace(marker,"run.done = Promise.resolve().then(() => execute(run)).finally(()=>{delete run.input.files});")};
        });
        b.onLoad({filter:/mysqlWorkbench\.ts$/},async({path})=>{
            const source=await readFile(path,"utf8");
            const start=source.indexOf("export function databaseError");
            const end=source.indexOf("type Session =",start);
            if(start<0||end<start)throw Error("mysql policy adapter needs updating");
            return {loader:"ts",contents:'import nodeSqlParser from "node-sql-parser";\n'+source.slice(start,end)+'\nexport {readOnlyStatement,usesSessionVariables,containsIndirectSource};'};
        });
        b.onLoad({filter:/redisService\.ts$/},async ({path})=>({
            loader:"ts",contents:'import {idleTimer as setTimeout, cancelIdle as clearTimeout} from "ioredis";\n'+await readFile(path,"utf8")
        }));
        b.onResolve({filter:/\/(httpClientSend|httpClientScript)\.js$/},()=>({path:file("storage/jobs.js")}));
        b.onResolve({filter:/\/httpClientLoadtestEngine\.js$/},()=>({path:file("storage/loadtest.js")}));
        b.onResolve({filter:/^node-sql-parser$/},()=>({path:file("storage/parser.js")}));
        b.onResolve({filter:/^(mysql2\/promise|pg|fs|better-sqlite3)$/},({path,importer})=>{
            if(path==="mysql2/promise"||path==="pg"||importer.endsWith("quickSql.ts"))return {path:file("storage/databases.js")};
        });
        b.onResolve({filter:/^crypto$/},()=>({path:file("storage/crypto.js")}));
        b.onResolve({filter:/^ioredis$/},()=>({path:file("storage/redis.js")}));
        b.onResolve({filter:/^(better-sqlite3|path|node:(crypto|path|net|os|http|fs\/promises))$|\/(httpClientZip|httpClientNetworkAccess|stringToolsText|deviceKey|sqlitePath|vaultCrypto|httpClientMock|lanAddresses)\.js$/},
            () => ({path:file("storage/native.js")}));
    }}]
});
await build({
    entryPoints:[file("images.js")],outfile:process.argv[2].replace(/http\.js$/,"images.js"),
    bundle:true,format:"iife",platform:"neutral",target:"es2022"
});
const fontSource=await readFile(file("../../server/src/utils/svgToIconfont.ts"),"utf8");
function section(from,to){
    const start=fontSource.indexOf(from),end=fontSource.indexOf(to,start);
    if(start<0||end<0)throw Error("iconfont adapter needs updating");
    return fontSource.slice(start,end);
}
await build({
    stdin:{loader:"ts",resolveDir:file("."),contents:[
        'import svg2ttf from "svg2ttf";',
        section("function toCssUnicode","/** SVG"),
        section("function buildCssWithFormats","function convertTtfFormats"),
        section("function buildHtml","async function svgPathsToSvgFont"),
        'globalThis.ttf=svg=>new Uint8Array(svg2ttf(svg,{copyright:"Super Toolbox"}).buffer).buffer;',
        'globalThis.templates=(name,prefix,list)=>{const entries=JSON.parse(list);return JSON.stringify([buildCssWithFormats(name,prefix,entries,{woff:true,woff2:true}),buildHtml(name,prefix,entries)]);};'
    ].join("\n")},
    outfile:process.argv[2].replace(/http\.js$/,"fonts.js"),
    bundle:true,format:"iife",platform:"neutral",mainFields:["main"],target:"es2022"
});
