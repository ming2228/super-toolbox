import assert from "node:assert/strict";
import {test} from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {readFileSync} from "node:fs";
import {queue} from "./dispatch.ts";
import {incremental} from "./incremental.ts";
import {validateMysqlQueryEditor} from "../../../rust-server/scripts/core/utils/mysqlQueryDiagnostics.ts";
import {loadParser} from "./runtime.ts";

test("cancelled edits share the pending download, ignore stale replies and release the idle worker", async () => {
	const sent: number[] = [];
	let terminated = 0;
	const worker = {
		postMessage({id}: {id: number}) { sent.push(id); },
		onmessage(_event: unknown) {},
		terminate() {terminated++;}
	};
	const run = queue(() => worker as unknown as Worker, 10);
	const first = new AbortController();
	const second = new AbortController();
	const one = run("first", first.signal);
	const two = run("second", second.signal);
	const last = run("last");
	first.abort();
	second.abort();
	await Promise.all([assert.rejects(one, {name:"AbortError"}), assert.rejects(two, {name:"AbortError"})]);
	assert.deepEqual(sent, [1]);
	worker.onmessage({data:{id:1, result:"outdated"}});
	assert.deepEqual(sent, [1, 3]);
	worker.onmessage({data:{id:3, result:"new"}});
	assert.equal(await last, "new");
	await sleep(30);
	assert.equal(terminated, 1);
});

test("incremental validation rebases UTF-16 offsets, invalidates boundaries and preserves the cap", async () => {
	const calls: string[] = [];
	const parse = incremental(async sql => {calls.push(sql); return validateMysqlQueryEditor(sql);});
	const samples = ["SELECT '😀;';SELECT", "SELECT 'other'; SELECT", "SELECT 1; SELECT x FROM",
		"SELECT 'unclosed; SELECT", "SELECT 'a\\b'; SELECT", "SELECT ;".repeat(25),
		"DELIMITER //\nSELECT 1//\nDELIMITER ;\nSELECT"];
	for (const sql of samples) assert.deepEqual(await parse(sql),validateMysqlQueryEditor(sql));
	assert.equal(calls.filter(x=>x==="SELECT").length,1);
});

test("packaged WASM has no imports and shares the Rust result contract", async t => {
	for (const name of ["java","mysql"]) {
		const bytes = readFileSync(new URL("../../parser/"+name+".wasm",import.meta.url));
		assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)),[]);
		const mock = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
		const parse = await loadParser(name);
		assert.ok(parse);
		if(name==="java") {
			const result = parse<{dts:string}>({sources:[{content:"class Item { java.util.Map<String, List<Integer>> data; }"}]});
			assert.match(result!.dts, /data: Record<string, number\[\]>;/);
			assert.equal(parse({sources:[{content:"class Broken {"}]}),null);
		} else {
			assert.deepEqual(parse({sql:"SELECT COUNT(*) FROM orders WHERE amount > 0"}),[]);
			assert.equal(parse({sql:"SELECT id FROM"}),null);
		}
		mock.mock.restore();
	}
});
