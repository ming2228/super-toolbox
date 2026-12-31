import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {LuaFactory} from "wasmoon";
import {batchInputs,batchTokens} from "../databaseScripts.ts";
import {batchSource} from "./databaseBatch.ts";
import {databaseHintSamples,crossFieldFilter,variables,variableInfo,type Context} from "./databaseVariables.ts";
import {quickScript} from "./quickScript.ts";
import {runLua} from "./luaRuntime.ts";
import {runtimes} from "./scriptRuntimes.ts";
import {loadProgram,wasiScript} from "./wasiScript.ts";

function context(language:Context["language"], type="json", value='{"message":"同步完成","id":9007199254740993}'): Context {
	const rows = [{cells:[null,"abc"]},{cells:[value,"ok"]}];
	return {language,typed:true,index:0,mode:"filter",fields:[{name:"task_data",type},{name:"status",type:"varchar"}],
		rows,scope:new Set(rows)};
}

test("variable values follow the active mapping and keep original indexes and integer precision",()=>{
	const ctx=context("javascript");
	assert.equal(variableInfo(ctx,"data").type,"Object");
	assert.match(variableInfo(ctx,"data").text,/9007199254740993/);
	assert.equal(variableInfo(ctx,"index").text,"1");
	assert.equal(variableInfo({...ctx,exportOffset:500},"index").text,"501");
	assert.equal(variableInfo(ctx,"raw").type,"string");
	assert.equal(variableInfo({...ctx,typed:false},"data").text,variableInfo(ctx,"raw").text);
	assert.equal(variableInfo({...ctx,mode:"transform",scope:new Set([ctx.rows[0]])},"data").text,"null");
	assert.equal(variableInfo({...ctx,rows:[]},"row").text,"");
	assert.equal(variableInfo({...ctx,rows:[]},"column").text,'"task_data"');
});

test("large raw fields are restored in variable samples and cross-column filters", async () => {
	const value = "x".repeat(65536);
	for (const language of ["javascript","php"] as const) {
		const ctx = {...context(language,"json",value),typed:false};
		for (const key of ["data","raw","row","rawRow"] as const) {
			assert.match(variableInfo(ctx,key).text,/x{1000}/);
		}
	}
	const ctx = {...context("javascript","json",value),typed:false,index:1};
	const code = "return row.task_data?.length === 65536 && row.task_data === rawRow.task_data && data === raw;";
	const [batch] = batchInputs(ctx.rows,ctx.fields,{...ctx,code});
	const script = batchSource("javascript",code,"filter",true);
	assert.deepEqual(batchTokens(await quickScript("javascript",script,batch.source,[]),2),["false","true"]);
});

test("large JSON samples display exact typed values and the original document", () => {
	const text = '{"id":9007199254740993,"payload":"' + "a".repeat(65536) + '"}';
	for (const language of ["javascript","php","lua"] as const) {
		const ctx = context(language,"json",text);
		assert.match(variableInfo(ctx,"data").text,/"id": 9007199254740993/);
		assert.match(variableInfo(ctx,"row").text,/"id": 9007199254740993/);
		assert.ok(variableInfo(ctx,"raw").text.startsWith(JSON.stringify(text).slice(0,100)));
		assert.ok(variableInfo(ctx,"rawRow").text.includes(JSON.stringify(text).slice(0,100)));
	}
});

test("duplicate JSON keys keep the final exact value in previews and both keys in raw text", () => {
	for (const language of ["javascript","typescript","lua","python","php","ruby"] as const) {
		for (const size of [1,66000]) {
			const text = '{"id":1,"id":9007199254740993,"pad":"' + "x".repeat(size) + '"}';
			const ctx = context(language,"json",text);
			for (const name of ["row","data"] as const) {
				assert.match(variableInfo(ctx,name).text,/"id": 9007199254740993/);
			}
			assert.ok(variableInfo(ctx,"raw").text.startsWith(JSON.stringify(text).slice(0,30)));
		}
	}
});

test("PHP increment covers unsigned INT values outside WASI integer range", () => {
	const ctx = context("php", "int", "4294967295");
	const info = variableInfo({...ctx, mode:"transform"}, "data");
	assert.equal(info.type, "ExactDecimal");
	assert.equal(info.examples.find(item => item.title === "数值加一")?.code, "return decimal((string)$data)->add(1);");
});

for (const language of ["javascript","typescript"] as const) {
	test(language+" compares the exact cross-field threshold and describes large doubles",async()=>{
		assert.equal(variableInfo(context(language,"double","1e20"),"data").type,"Decimal");
		assert.equal(variableInfo(context(language,"double","1.25"),"data").type,"number");
		const ctx = context(language,"decimal");
		const rows = ["100.0000000000000001","100","99.9999999999999999",null].map(value=>({cells:[value,"深圳店"]}));
		const [batch] = batchInputs(rows,[ctx.fields[0],{name:"shop_name",type:"varchar"}],{...ctx,code:crossFieldFilter});
		const result = await quickScript(language,batchSource(language,crossFieldFilter,"filter",true),batch.source,[]);
		assert.deepEqual(batchTokens(result,4),["true","false","false","false"]);
	});
}

const dir=process.env.SUPER_TOOLBOX_WASI_DIR;
for (const language of ["javascript","typescript","lua","python","php","ruby"] as const) {
	test(language+" ZEROFILL sample uses numeric input and retains original text",()=>{
		const ctx=context(language,"int","00007");
		const info=variableInfo({...ctx,mode:"transform"},"data");
		assert.equal(info.type,language==="ruby" ? "Integer" : language==="python" || language==="php" ? "int" : "number");
		assert.equal(info.text,"7");
		assert.ok(info.examples.some(item=>item.title==="数值加一"));
		assert.equal(variableInfo(ctx,"raw").text,'"00007"');
		assert.equal(variableInfo({...ctx,typed:false},"data").text,'"00007"');
	});
	const optional = language==="python" || language==="php" || language==="ruby";
	test(language+" variable examples compile and run against typed and original values",{skip:optional && !dir},async()=>{
		const lua = language==="lua" ? new LuaFactory() : undefined;
		const program = optional ? await loadProgram(language) : undefined;
		let bytes:ArrayBuffer;
		if (optional) {
			const runtime=runtimes[language];
			const file=readFileSync(join(dir!,new URL(runtime.url).pathname.split("/").at(-1)!));
			assert.equal(createHash("sha256").update(file).digest("hex"),runtime.hash);
			bytes=Uint8Array.from(file).buffer;
		}
		const json = context(language);
		for (const ctx of [json,{...json,typed:false},context(language,"int","00007"),context(language,"decimal","00012.50"),context(language,"decimal","12.50"),context(language,"bigint","9007199254740993"),
			context(language,"int","4294967295"),context(language,"date","2026-12-27"),context(language,"json",'["abc"]'),context(language,"json",'{"a\'b$test#{name}": 1}')]) {
			const expressions:string[]=[];
			for (const mode of ["filter","transform"] as const) {
				for(const variable of variables) {
					const {examples}=variableInfo({...ctx,mode},variable);
					assert.ok(examples.length>=2);
					expressions.push(...examples.map(e=>e.code.replace(/^return /,"").replace(/;$/,"")));
				}
			}
			const all = expressions.map(expr=>"("+expr+")").join(", ");
			const code = language==="lua" ? "return array{"+all+"}" : "return ["+all+"]"+(language==="php"?";":"");
			const [batch]=batchInputs(ctx.rows,ctx.fields,{...ctx,code},new Set([ctx.rows[1]]));
			const script=batchSource(language,code,"transform");
			const result=optional ? wasiScript(program!,bytes!,script,batch.source,[]) : language==="lua" ?
				await runLua(lua!,script,batch.source,[]) : await quickScript(language,script,batch.source,[]);
			const [token]=batchTokens(result,1);
			assert.ok(token,code);
			assert.equal(JSON.parse(token).length,expressions.length);
		}
	});
}

test("hover samples reflect mapping, row scope and export offsets without fetching cells",()=>{
	const ctx=context("javascript");
	const result=databaseHintSamples({...ctx,mode:"transform",scope:new Set([ctx.rows[1]]),exportOffset:5});
	assert.equal(String(result.index[0]),"6");
	assert.equal(String((result.data[0] as {id:unknown}).id),"9007199254740993");
	assert.equal(result.raw[0],ctx.rows[1].cells[0]);
	assert.deepEqual(databaseHintSamples({...ctx,typed:false}).data,[null,ctx.rows[1].cells[0]]);
	assert.deepEqual(databaseHintSamples({...ctx,rows:[{cells:[{kind:"truncated",text:"x"},"ok"]}]}),{});
});
