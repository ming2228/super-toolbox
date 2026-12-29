import {schema,columns} from "./core/utils/schema.mjs";
import {readFile,writeFile} from "node:fs/promises";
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
            // Load the embedded mock module only when a template needs it.
            b.onResolve({filter: /^better-mock$/}, args => args.kind === "import-statement"
                ? {path: args.path, namespace: "http-mock"} : undefined);
            b.onLoad({filter: /.*/, namespace: "http-mock"}, () => ({
                contents: 'const {loadMock}=globalThis.host; let mock; export default {mock: template => (mock??=loadMock())(template)};',
                resolveDir: file("./")
            }));
            b.onResolve({filter: /\/storage\/jobs\.js$/}, () => ({path: file("script.js")}));
            b.onResolve({filter: /\/httpClientStore\.js$/}, () => ({path: file("store.js")}));
        }
    }]
});

await build({
    stdin:{contents:'import Mock from "better-mock"; export const mock=value=>Mock.mock(value);',resolveDir:file("./")},
    outfile: process.argv[2].replace(/http\.js$/, "http-mock.js"),
    bundle:true,format:"esm",platform:"neutral",target:"es2022",mainFields:["main"]
});

const app = JSON.parse(await readFile(file("../../app-client/src-tauri/tauri.conf.json"), "utf8"));
const serverInfo = {
    name: process.env.SUPER_TOOLBOX_PRODUCT_NAME || app.productName,
    version: process.env.SUPER_TOOLBOX_DISPLAY_VERSION || app.version
};

// Keep parsers out of every workspace and auxiliary VM until the first
// actual parse. The host only accepts these fixed, compiled-in modules.
const out = name => process.argv[2].replace(/http\.js$/, name + ".js");
await writeFile(process.argv[2].replace(/http\.js$/, "schema.json"), JSON.stringify({schema,columns}));
const lazy = {
    mysqlTableReference:["mysqlTableReference","mysqlHoverReference","mysqlColumnDefinition"],
    mysqlMcpSql:["analyzeMcpMysql","editMysqlSql"],
    javaToDts:["javaSourcesToDts"]
};
const load = name => "const api=()=>loadParser("+JSON.stringify(name)+");";
const dialects = ["mysql","sqlite","postgresql"];
const grammars = {
    name:"dialects",
    setup(b){
        b.onResolve({filter:/^node-sql-parser\/build\//}, args=>({path:args.path,namespace:"dialect"}));
        b.onLoad({filter:/.*/,namespace:"dialect"},({path})=>{
            const name = path.split("/").pop().split(".")[0];
            if(!dialects.includes(name)) throw Error("Unknown SQL dialect "+name);
            return {contents:load(name)+"export default {get Parser(){return api().default.Parser}};"};
        });
    }
};
const parsers = {
    name:"parsers",
    setup(b){
        b.onLoad({filter:/redisDeleteList\.mjs$/},async()=>({
            contents:"export default "+JSON.stringify(await readFile(file("../src/storage/redis/native/delete_list.lua"),"utf8"))
        }));
        b.onLoad({filter:/[\\/](mysqlEditorParser|mysqlTableReference|mysqlMcpSql|javaToDts)\.ts$/},({path})=>{
            const name = path.split(/[\\/]/).pop().slice(0,-3);
            if (name === "mysqlMcpSql") return {contents: load("editor") + `
                export const editMysqlSql=(...args)=>api().editMysqlSql(...args);
                export function analyzeMcpMysql(sql,definition=false,lowerCase=false) {
                    const relation = !definition && host.mcpRelation(sql);
                    if (!relation) return api().analyzeMcpMysql(sql,definition,lowerCase);
                    const parts = relation.split(".");
                    const table = parts.length===1 ? {name:relation} : {schema:parts[0],name:parts[1]};
                    return {permissions:new Set(),reads:[table],tables:[table],references:[],changesTemporaryTables:false};
                }
            `};
            const body = name==="mysqlEditorParser"
                ? "export const mysqlEditorParser={validate:(...args)=>api().mysqlEditorParser.validate(...args)};"
                : lazy[name].map(fn=>"export const "+fn+"=(...args)=>api()."+fn+"(...args);").join("");
            return {contents:load(name==="javaToDts"?"java":"editor")+body};
        });
    }
};
async function parser(name,contents){
    await build({
        stdin:{contents,resolveDir:file("./"),loader:"ts"},outfile:out(name),
        bundle:true,format:"iife",globalName:"parserExports",platform:"neutral",
        mainFields:["main"],conditions:["import"],target:"es2022",
        banner:{js:"(()=>{const loadParser=globalThis.loadStorageParser;" },footer:{js:"return parserExports;})()"},
        minifyWhitespace:true, minifySyntax:true, plugins:dialects.includes(name)?[]:[grammars]
    });
}
for(const dialect of dialects)await parser(dialect,'export {default} from "node-sql-parser/build/'+dialect+'.js"');
// Share one grammar, but initialize navigation and MCP only on first use.
await parser("editor", 'export {mysqlEditorParser} from "./core/utils/mysqlEditorParser.ts";'+
    ["mysqlTableReference","mysqlMcpSql"].flatMap(name=>lazy[name].map(fn=>
        'export const '+fn+'=(...args)=>require("./core/utils/'+name+'.ts").'+fn+'(...args);')).join(""));
await parser("java",'export {javaSourcesToDts} from "./core/utils/javaToDts.ts"');

// Storage is a separate, trusted runtime. It never evaluates request scripts.
await build({
    entryPoints: [file("storage/main.js")],
    banner:{js:`{
        const parsers = new Map();
        const loadParser = globalThis.loadStorageParser = name => {
            const item = parsers.get(name) ?? {exports:host.parser(name)};
            item.last = host.elapsed();
            parsers.set(name,item);
            return item.exports;
        };
        globalThis.releaseStorageParsers = (force, now = host.elapsed()) => {
            let count = 0;
            for (const [name,item] of parsers) {
                if (force || now - item.last >= (name === "java" ? 120000 : 300000)) {
                    parsers.delete(name);
                    count++;
                }
            }
            return [count,parsers.size];
        };
    `},
    footer:{js:"}"},
    plugins:[grammars,parsers],
    define: {__MCP_SERVER_INFO__: JSON.stringify(serverInfo)},
    outfile: process.argv[2].replace(/http\.js$/, "storage.js"),
    bundle: true, format: "iife", platform:"neutral", target:"es2022",
    mainFields:["main"], conditions:["import"]
});

await build({
    entryPoints:[file("fonts.ts")],outfile:process.argv[2].replace(/http\.js$/,"fonts.js"),
    bundle:true,format:"iife",platform:"neutral",mainFields:["main"],target:"es2022"
});

import {catalog} from "./build-catalog.mjs";
await writeFile(process.argv[2].replace(/http\.js$/, "catalog.json"),catalog(await readFile(out("storage"),"utf8"),serverInfo));
