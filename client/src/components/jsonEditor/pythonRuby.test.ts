import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram, wasiScript} from "./wasiScript.ts";

// Supply the pinned optional runtime files locally. Tests never fetch them.
const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
for (const language of ["python", "ruby"] as const) {
	test(language + " places user code on line 3", async () => {
		assert.equal((await loadProgram(language)).header.split("\n").length, 3);
	});

	test(language + " preserves native integers and decimals in the pinned WASM", {
		skip: dir ? false : "Set SUPER_TOOLBOX_WASI_DIR to the local WASM directory"
	}, async () => {
		const program = await loadProgram(language);
		const runtime = runtimes[language];
		const data = readFileSync(join(dir!, language + "-" + runtime.version + ".wasm"));
		assert.equal(data.length, runtime.size);
		assert.equal(createHash("sha256").update(data).digest("hex"), runtime.hash);
		const bytes = Uint8Array.from(data).buffer;
		const number = language === "python" ? "Decimal" : "BigDecimal";
		const run = (code: string, input = "{}") => wasiScript(program, bytes, code, input, []);
		const source = '{"id":9007199254740993,"amount":1.123456789012345678901,"name":"测试"}';
		assert.equal(run(`return [data["id"] + 1, data["amount"] + ${number}("0.2"), data, ${number}("0.1") + ${number}("0.2")]`, source),
			`[9007199254740994,1.323456789012345678901,${source},0.3]`);
		assert.match(run("return data", "1e400"), /^(?:1[Ee]\+?400|0\.1e401)$/);
		assert.throws(() => run(`return ${number}("NaN")`), /非有限/);
		assert.throws(() => run("return data", "1e-99999999999999999999999"), /范围|InvalidOperation/);
	});
}
