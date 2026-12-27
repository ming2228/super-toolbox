import {createHash} from "node:crypto";
import {mkdir, readFile, stat, writeFile} from "node:fs/promises";
import {basename, join} from "node:path";
import {LuaFactory} from "wasmoon";
import glue from "wasmoon/dist/glue.wasm";
import {runLua} from "../../client/src/components/jsonEditor/luaRuntime.ts";
import {quickScript} from "../../client/src/components/jsonEditor/quickScript.ts";
import {loadProgram, wasiScript} from "../../client/src/components/jsonEditor/wasiScript.ts";
import {runtimes} from "../../client/src/components/jsonEditor/scriptRuntimes.ts";
import {processExportBatch} from "../../client/src/http/databaseExportProcessing.ts";

const packages = new Map();
let lua;

async function prepare(language) {
    if (language === "javascript" || language === "typescript") return;
    if (language === "lua") {
        const path = join(__dirname, "glue.wasm");
        await writeFile(path, glue, {flag:"wx"});
        lua = new LuaFactory(path);
        return;
    }
    if (!Object.hasOwn(runtimes,language)) throw Error("不支持的脚本语言");
    const {size,hash,url} = runtimes[language];
    const dir = process.argv[2];
    const path = join(dir, basename(new URL(url).pathname));
    const valid = bytes => bytes.length === size && createHash("sha256").update(bytes).digest("hex") === hash;
    const cached = await stat(path).catch(() => null);
    if (cached?.isFile() && cached.size === size) {
        const bytes = await readFile(path);
        if (valid(bytes)) {
            packages.set(language,bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+size));
            return;
        }
    }
    const bytes = new Uint8Array(size);
    try {
        const response = await fetch(url,{redirect:"error",signal:AbortSignal.timeout(45000)});
        if (!response.ok) throw Error("HTTP " + response.status);
        let offset = 0;
        for await (const chunk of response.body) {
            bytes.set(chunk, offset);
            offset += chunk.length;
        }
        if (offset !== size || !valid(bytes)) throw Error("运行环境完整性校验失败");
    } catch (error) {
        throw Error(language + " 运行环境下载失败，请检查网络或预置 SUPER_TOOLBOX_WASI_DIR 下的 " +
            basename(path) + " (" + error.message + ")");
    }
    // Cache only verified modules. Never overwrite existing files or follow a link for writes.
    try {
        await mkdir(dir,{recursive:true,mode:0o700});
        await writeFile(path,bytes,{flag:"wx",mode:0o600});
    } catch { /* Concurrent download or read-only cache. */ }
    packages.set(language,bytes.buffer);
}

async function execute(language,code,source) {
    if (typeof code !== "string" || typeof source !== "string" ||
        code.length > 256*1024 || source.length > 16*1024*1024) throw Error("源数据最多 16M 字符，脚本最多 256K 字符");
    JSON.parse(source);
    const logs = [];
    let result;
    if (language === "javascript" || language === "typescript") result = await quickScript(language,code,source,logs);
    else if (language === "lua") result = await runLua(lua,code,source,logs);
    else result = wasiScript(await loadProgram(language),packages.get(language),code,source,logs);
    if (result.length > 16*1024*1024) throw Error("脚本结果过大");
    JSON.parse(result);
    return {result,logs};
}

async function main() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const {language,code,source,plan,offset,rows} = JSON.parse(Buffer.concat(chunks).toString());
    const languages = plan ? plan.columns.flatMap(c => [c.filter?.language,c.transform?.language].filter(Boolean)) : [language];
    await Promise.all(Array.from(new Set(languages),prepare));
    process.stdout.write("ready\n");
    if (plan) return processExportBatch({id:0,offset,rows},plan,new AbortController().signal,execute);
    return execute(language,code,source);
}
function reply(value) {
    process.stdout.write(JSON.stringify(value), () => process.exit(0));
}
main().then(reply).catch(error => reply({error:(error?.line ? "第 " + error.line + " 行 " : "") +
    String(error?.message || "脚本执行失败").slice(0,3000)}));
