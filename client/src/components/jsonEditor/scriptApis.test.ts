import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {basename, join} from "node:path";
import {LuaFactory} from "wasmoon";
import {scriptDependencies} from "./scriptApis.ts";
import {quickScript} from "./quickScript.ts";
import {runLua} from "./luaRuntime.ts";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram, wasiScript} from "./wasiScript.ts";

const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
for (const language of ["javascript", "typescript", "lua", "python", "ruby", "php"] as const) {
	const optional = language === "python" || language === "ruby" || language === "php";
	test(language + " dependency examples produce valid JSON", {
		skip: optional && !dir ? "Set SUPER_TOOLBOX_WASI_DIR to the local WASM directory" : false
	}, async () => {
		let bytes: ArrayBuffer;
		if (optional) {
			const runtime = runtimes[language];
			const file = readFileSync(join(dir!, basename(runtime.url)));
			assert.equal(createHash("sha256").update(file).digest("hex"), runtime.hash);
			bytes = Uint8Array.from(file).buffer;
		}
		const lua = language === "lua" ? new LuaFactory() : undefined;
		for (const dependency of scriptDependencies[language]) {
			for (const [signature,,code] of dependency.apis) {
				const result = optional ? wasiScript(await loadProgram(language), bytes!, code, "{}", []) :
					language === "lua" ? await runLua(lua!, code, "{}", []) :
					await quickScript(language, code, "{}", []);
				assert.doesNotThrow(() => JSON.parse(result),signature);
			}
		}
	});
}
