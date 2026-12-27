import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {LuaFactory} from "wasmoon";
import {batchSource} from "./databaseBatch.ts";
import {batchInputs, batchTokens} from "../databaseScripts.ts";
import {runLua} from "./luaRuntime.ts";
import {quickScript} from "./quickScript.ts";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram, wasiScript} from "./wasiScript.ts";

const values = [null, false, 0, "", "0", "OK"];
const pass = (value:unknown) => ({ok:true, value});
const fail = {ok:false};
const source = JSON.stringify(values.map((data,index) => ({
	data, raw:data, index, row:{test:data}, rawRow:{test:data}, column:"test", columnType:"json", types:{test:"json"}, typed:true
})));
const numeric = '[{"data":0.1,"raw":"0.10","row":{"id":9007199254740993},"rawRow":{"id":"9007199254740993"},"column":"amount","columnType":"decimal","types":{"id":"bigint"},"typed":true,"index":0}]';
const vm = new LuaFactory();

for (const language of ["javascript","typescript","lua"] as const) {
	test(language + " batches transformations, native truthiness, errors and high precision", async () => {
		const run = async (code:string, mode:"filter"|"transform", input = source) => {
			const script = batchSource(language,code,mode);
			const result = language === "lua" ? await runLua(vm,script,input,[]) : await quickScript(language,script,input,[]);
			if (mode === "filter") return result;
			const tokens = batchTokens(result,JSON.parse(input).length);
			return "[" + tokens.map(token => token === undefined ? '{"ok":false}' : '{"ok":true,"value":'+token+'}').join(",") + "]";
		};
		const lua = language === "lua";
		if (lua) {
			const shared = batchSource(language, "shared = shared or {} shared[1] = index return shared", "transform");
			assert.deepEqual(batchTokens(await runLua(vm,shared,source,[]),values.length),values.map((_,i) => "["+i+"]"));
		}
		const underflow = lua ? 'return decimal("1e-9000000000000000"):div(10)' : 'return decimal("1e-9000000000000000").div(10)';
		assert.deepEqual(JSON.parse(await run(underflow, "transform", numeric)), [fail]);
		const predicate = batchSource(language,lua ? 'if index == 2 then error("bad") end return data'
			: 'if (index === 2) throw Error(); return data;', "filter", true);
		const checked = await (lua ? runLua(vm,predicate,source,[]) : quickScript(language,predicate,source,[]));
		assert.deepEqual(JSON.parse(checked),values.map((v,i) => i === 2 ? fail : pass(Boolean(v) || (lua && i >= 2))));
		assert.deepEqual(JSON.parse(await run("return data", "transform")),values.map(pass));
		assert.deepEqual(JSON.parse(await run("return data", "filter")), values.map((value,i) => value || (lua && i >= 2) ? pass(true) : fail));
		assert.deepEqual(JSON.parse(await run(lua ? 'if index == 2 then error("oops") end return data'
			: 'if (index === 2) throw Error("oops"); return data;', "transform")),values.map((value,i) => i === 2 ? fail : pass(value)));
		assert.deepEqual(JSON.parse(await run("return row.missing","transform")), values.map(() => fail));
		assert.deepEqual(JSON.parse(await run(lua ? "return data ~= null" : "return data !== null", "filter", numeric)),[pass(true)]);
		assert.deepEqual(JSON.parse(await run(lua ? "if index == 2 then return 1/0 end return data"
			: "return index === 2 ? Infinity : data", "transform")),values.map((value,i) => i === 2 ? fail : pass(value)));
		assert.match(await run(lua ? 'return {data:plus("0.2"), row.id + 1}' : 'return [data.plus("0.2"), row.id + 1n]', "transform",numeric),
			/\[0\.3,9007199254740994\]/);
		await assert.rejects(run("return (","filter"));
	});
}

for (const language of ["javascript","typescript"] as const) {
	test(language+" snapshots returns once and isolates throwing getters and toJSON",async()=>{
		const code = batchSource(language,`
			let calls = 0;
			if (index === 1) return {get bad(){throw Error("bad getter");}};
			if (index === 2) return {toJSON(){throw Error("bad toJSON");}};
			if (index === 3) return {get value(){return ++calls;}};
			return {toJSON(){if (++calls > 1) throw Error("twice"); return index;}};`, "transform");
		const result = await quickScript(language,code,source,[]);
		assert.deepEqual(batchTokens(result,values.length),["0",undefined,undefined,'{"value":1}',"4","5"]);
	});
}

test("Lua row isolation does not swallow a sandbox timeout", async () => {
	const script = batchSource("lua","while true do end", "filter");
	await assert.rejects(runLua(vm,script,numeric,[]),/超时/);
});

const dir = process.env.SUPER_TOOLBOX_WASI_DIR;
for (const language of ["javascript","typescript","lua","python","php","ruby"] as const) {
	const builtin = language === "javascript" || language === "typescript" || language === "lua";
	async function transform(code:string, input:string) {
		const script = batchSource(language,code,"transform");
		if (language === "lua") return runLua(vm,script,input,[]);
		if (language === "javascript" || language === "typescript") return quickScript(language,script,input,[]);
		const runtime = runtimes[language];
		const wasm = readFileSync(join(dir!, new URL(runtime.url).pathname.split("/").at(-1)!));
		assert.equal(createHash("sha256").update(wasm).digest("hex"),runtime.hash);
		return wasiScript(await loadProgram(language),Uint8Array.from(wasm).buffer,script,input,[]);
	}
	test(language + " resolves duplicate keys in short and 66000-character padded JSON in the same batch", {skip:!builtin && !dir}, async () => {
		const code = {
			javascript:"return [data.id,row[column].id,index]",
			typescript:"return [data.id,row[column].id,index]",
			lua:"return {data.id,row[column].id,index}",
			python:'return [data["id"],row[column]["id"],index]',
			ruby:'return [data["id"],row[column]["id"],index]',
			php:'return [$data->id,$row->$column->id,$index];'
		}[language];
		const doc = (size:number) => '{"id":1,"id":9007199254740993,"pad":"' + "x".repeat(size) + '"}';
		const rows = [doc(1),doc(66000).slice(0,-1),doc(66000),'{"id":42}'].map(text=>({cells:[text]}));
		const [batch] = batchInputs(rows,[{name:"doc",type:"json"}],{language,index:0,typed:true,mode:"transform",code});
		assert.deepEqual(batch.included,[rows[0],rows[2],rows[3]]);
		assert.deepEqual(batchTokens(await transform(code,batch.source),3),[
			"[9007199254740993,9007199254740993,0]","[9007199254740993,9007199254740993,2]","[42,42,3]"
		]);
	});
	test(language + " restores a 4 MiB typed JSON field without rounding or aliasing", {skip:!builtin && !dir}, async () => {
		const code = {
			javascript:"data.id = 1; return [data.text.length,raw === rawRow[column],row[column].id,data.marker]",
			typescript:"data.id = 1; return [data.text.length,raw === rawRow[column],row[column].id,data.marker]",
			lua:"data.id = 1 return {#data.text,raw == rawRow[column],row[column].id,data.marker}",
			python:'data["id"] = 1\nreturn [len(data["text"]),raw == rawRow[column],row[column]["id"],data["marker"]]',
			ruby:'data["id"] = 1; return [data["text"].size,raw == rawRow[column],row[column]["id"],data["marker"]]',
			php:'$data->id = 1; return [strlen($data->text),$raw === $rawRow->$column,$row->$column->id,$data->marker];'
		}[language];
		const size = 4 * 1024 * 1024;
		const text = '{"id":9007199254740993,"marker":"\\u00000","text":"' + "x".repeat(size) + '"}';
		const [{source:input}] = batchInputs([{cells:[text]}],[{name:"doc",type:"json"}],
			{language,index:0,typed:true,mode:"transform",code});
		assert.ok(input.length < size + 1024);
		const result = await transform(code,input);
		assert.deepEqual(batchTokens(result,1),['[4194304,true,9007199254740993,"\\u00000"]']);
	});
	test(language + " evaluates a 4 MiB LONGTEXT once with raw, mapped and cross-column values", {skip:!builtin && !dir}, async () => {
		const code = {
			javascript:"return [data.length,raw.length,row[column].length,rawRow[column].length,row.id]",
			typescript:"return [data.length,raw.length,row[column].length,rawRow[column].length,row.id]",
			lua:"return {#data,#raw,#row[column],#rawRow[column],row.id}",
			python:'return [len(data),len(raw),len(row[column]),len(rawRow[column]),row["id"]]',
			ruby:'return [data.size,raw.size,row[column].size,rawRow[column].size,row["id"]]',
			php:'return [strlen($data),strlen($raw),strlen($row->$column),strlen($rawRow->$column),$row->id];'
		}[language];
		const size = 4 * 1024 * 1024;
		const [{source:input}] = batchInputs([{cells:["a".repeat(size),"9007199254740993"]}],
			[{name:"memo",type:"longtext"},{name:"id",type:"bigint"}],
			{language,index:0,typed:true,mode:"transform",code});
		assert.ok(input.length < size + 1024);
		const result = await transform(code,input);
		assert.deepEqual(batchTokens(result,1),["[4194304,4194304,4194304,4194304,9007199254740993]"]);
	});
}
for (const language of ["python","php","ruby"] as const) {
	test(language + " isolated row errors, native truthiness and exact decimals", {skip:!dir}, async () => {
		const runtime = runtimes[language];
		const wasm = readFileSync(join(dir!, new URL(runtime.url).pathname.split("/").at(-1)!));
		assert.equal(createHash("sha256").update(wasm).digest("hex"),runtime.hash);
		const bytes = Uint8Array.from(wasm).buffer;
		const program = await loadProgram(language);
		const run = (code:string,mode:"filter"|"transform",input = source) =>
			wasiScript(program,bytes,batchSource(language,code,mode),input,[]);
		const identity = language === "php" ? "return $data;" : "return data";
		if (language === "python") {
			const code = 'if data is not None:\n\treturn """first\n  second\n\nthird"""';
			const literal = JSON.stringify("first\n  second\n\nthird");
			assert.deepEqual(batchTokens(run(code,"transform",numeric),1),[literal]);
			assert.equal(wasiScript(program,bytes,code,"{}",[]),literal);
			assert.equal(wasiScript(program,bytes,'    return """a\nb"""',"{}",[]),JSON.stringify("a\nb"));
			assert.throws(() => wasiScript(program,bytes,"x = 1\nreturn 1 / 0","{}",[]),{line:2});
			assert.throws(() => run("x = 1\nreturn (","transform",numeric),{line:2});
		}
		if (language === "php") {
			const rows = ["false", '{"\\u0000bad":123}', "9007199254740993"].map(value => ({cells:[value]}));
			const [{source:input}] = batchInputs(rows,[{name:"test",type:"json"}],
				{language,index:0,typed:true,mode:"transform",code:identity});
			assert.deepEqual(batchTokens(run(identity,"transform",input),3),["false",undefined,"9007199254740993"]);
			const filter = batchSource(language,identity,"filter",true);
			assert.deepEqual(JSON.parse(wasiScript(program,bytes,filter,input,[])),[pass(false),fail,pass(true)]);
		}
		const error = {
			python: "if index == 2: raise ValueError()\nreturn data",
			ruby: 'raise "bad" if index == 2\nreturn data',
			php: 'if ($index == 2) throw new Exception(); return $data;'
		}[language];
		const exact = {
			python: 'return [data + Decimal("0.2"), row["id"] + 1]',
			ruby: 'return [data + BigDecimal("0.2"), row["id"] + 1]',
			php: 'return [$data->add("0.2"), $row->id->add(1)];'
		}[language];
		assert.deepEqual(batchTokens(run(error,"transform"),values.length),values.map((value,i) => i === 2 ? undefined : JSON.stringify(value)));
		const shared = {
			python: "global shared\nshared = globals().get('shared', [0])\nshared[0] = index\nreturn shared",
			ruby: "$shared ||= [0]\n$shared[0] = index\nreturn $shared",
			php: 'static $shared; $shared ??= new stdClass(); $shared->i = $index; return $shared;'
		}[language];
		assert.deepEqual(batchTokens(run(shared,"transform"),values.length),values.map((_,i) => JSON.stringify(language === "php" ? {i} : [i])));
		const firstTruthy = {php:5, ruby:2, python:4}[language];
		const checked = wasiScript(program,bytes,batchSource(language,error,"filter",true),source,[]);
		assert.deepEqual(JSON.parse(checked),values.map((_,i) => i === 2 ? fail : pass(i >= firstTruthy)));
		assert.deepEqual(JSON.parse(run(identity,"filter")),values.map((_,i) => i >= firstTruthy ? pass(true) : fail));
		assert.match(run(exact,"transform",numeric), /\[0\.30?,9007199254740994\]/);
	});
}
