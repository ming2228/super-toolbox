import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram, wasiScript} from "./wasiScript.ts";

const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
test("PHP WASI preserves numeric tokens and does arithmetic without floats", {skip:!dir}, async () => {
	const program = await loadProgram("php");
	const php = runtimes.php;
	const wasm = readFileSync(join(dir!, new URL(php.url).pathname.split("/").at(-1)!));
	assert.equal(wasm.byteLength, php.size);
	assert.equal(createHash("sha256").update(wasm).digest("hex"), php.hash);
	const bytes = Uint8Array.from(wasm).buffer;
	const logs:string[] = [];
	const run = (code:string, source="null") => wasiScript(program,bytes,code,source,logs);

	const source = '{"id":18446744073709551615,"x":-100.230000000000000001,"list":[1e400,2.3E-20,-0,true,null,{},[]],"text":"\\u0000123","escaped":"\\\"1234"}';
	assert.equal(run("return $data;",source), source);
	assert.equal(run("return json_decode_exact(json_encode_exact($data));",source), source);
	assert.equal(run("return $data->id->add(1);",source), "18446744073709551616");
	assert.equal(run("return decimal($data->x)->sub('0.000000000000000009')->mul('-2');",source), "200.46000000000000002");
	assert.equal(run("return [decimal('1e-4')->sub('1e+2'),decimal('-1')->add(2),decimal('0.1')->add('0.2'),decimal(1)->sub(1)];"),
		"[-99.9999,1,0.3,0]");
	assert.equal(run("return [$data[0]+1, $data[1]-1, $data[2]->sub(1)];", "[-2147483648,2147483647,2147483648]"),
		"[-2147483647,2147483646,2147483647]");
	assert.deepEqual(logs, []);
	assert.equal(run("return 1.25;"), "1.25");
	assert.match(logs.join(" "), /原生浮点数/);
	assert.throws(() => run("return decimal(1.25);"), /数字字符串/);
	assert.throws(() => run("return decimal('1e100000')->add(1);"), /指数/);
	assert.throws(() => run("return decimal('1,2');"), /合法的 JSON 数字/);
});
