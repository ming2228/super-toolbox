import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {basename, join} from "node:path";
import {test} from "node:test";
import {LuaFactory} from "wasmoon";
import {sandbox} from "../../utils/jsonPipelineSandbox.ts";
import {runLua} from "./luaRuntime.ts";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram, wasiSession} from "./wasiScript.ts";

for (const lang of ["javascript","typescript"] as const) {
	test(lang + " reuses the job module while isolating globals, prototypes and exceptions", async () => {
		const run = await sandbox(lang);
		const code = `const value${lang === "typescript" ? ": any" : ""} = data;
if (globalThis.seen || value.leak) throw Error("leaked");
globalThis.seen = true;
Object.prototype.leak = true;
JSON.parse = null;
if (!value.id) throw Error("missing");
return value.id;`;
		assert.equal(await run(code,'{"id":9007199254740993}'), "9007199254740993");
		await assert.rejects(async () => run(code,"{}"), {line:6,message:/missing/});
		assert.equal(await run("return data + 1","2"), "3");
		assert.equal(await run(code,'{"id":7}'), "7");
	});
}

test("QuickJS enforces memory and time limits independently for each batch", async () => {
	const run = await sandbox("javascript");
	await assert.rejects(async () => run("return new ArrayBuffer(128 * 1024 * 1024).byteLength", "null"), /out of memory/);
	await assert.rejects(async () => run("while(true) {}", "null"), /超时/);
	assert.equal(await run("return data", "1"), "1");
});

test("Lua uses a fresh state after a failed batch in the same factory", async () => {
	const factory = new LuaFactory();
	const code = 'assert(not seen); seen = true; assert(data); return data';
	await assert.rejects(runLua(factory,code,"false",[]), /assertion failed/);
	assert.equal(await runLua(factory,code,"1",[]), "1");
	assert.equal(await runLua(factory,code,"2",[]), "2");
});

const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
const scripts = {
	python:'global seen\nassert "seen" not in globals()\nseen = True\nreturn data',
	ruby:'raise "leaked" if $seen\n$seen = true\nreturn data',
	php:'if (isset($GLOBALS["seen"])) throw new Exception("leaked"); $GLOBALS["seen"] = true; return $data;'
};
for (const lang of ["python","ruby","php"] as const) {
	test(lang + " reuses bounded instructions with fresh globals and input files", {skip:!dir}, async () => {
		const runtime = runtimes[lang];
		const bytes = readFileSync(join(dir!,basename(runtime.url)));
		assert.equal(createHash("sha256").update(bytes).digest("hex"), runtime.hash);
		const run = wasiSession(await loadProgram(lang),Uint8Array.from(bytes).buffer);
		assert.equal(run(scripts[lang],"1"), "1");
		assert.equal(run(scripts[lang],"9007199254740993"), "9007199254740993");
	});
}
