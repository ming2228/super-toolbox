import test from "node:test";
import assert from "node:assert/strict";
import {lintContexts} from "./useScriptLint.ts";
import {sampleFieldNames} from "./pipelineFields.ts";
import {documentExamples} from "../../utils/jsonExamples.ts";
import {lintJs} from "./lintJs.ts";
import {lintLuaRuby} from "./lintLuaRuby.ts";
import {lintPyPhp} from "./lintPyPhp.ts";
import type {LintContext} from "./lintTypes.ts";

async function check(ctx:LintContext) {
	if(ctx.lang==="javascript"||ctx.lang==="typescript") return lintJs(ctx);
	if(ctx.lang==="lua"||ctx.lang==="ruby") return lintLuaRuby(ctx);
	return lintPyPhp(ctx);
}

for(const [lang,bad,input] of [
	["javascript","const decimal=0","let item=1"],
	["typescript","const dayjs=1","item=1"],
	["lua","local os={}","local item=1"],
	["python","Decimal=2","item=1"],
	["php","function decimal() {}","$item=2;"],
	["ruby","def BigDecimal(x); 0; end","item=3"]
] as const) {
	test(lang+" protects injected libraries and array item",async()=>{
		for(const ctx of [...lintContexts(lang,{filter:bad},[]),...lintContexts(lang,{transform:input},[])])
			assert.ok((await check(ctx)).some(issue=>issue.blocking),ctx.code);
	});
	test(lang+" accepts generated examples for array and object inputs",async()=>{
		const row={price:110,name:"测试",items:[1],nested:{id:2},active:true};
		for(const root of [[row],{a:row}]) {
			const sample=JSON.stringify(root);
			const fields=sampleFieldNames(sample);
			assert.ok(fields.includes("price"));
			for(const stage of ["filter","sort","transform"] as const) {
				for(const {code} of documentExamples(sample,lang,stage)) {
					const [ctx]=lintContexts(lang,{[stage]:code},fields,!Array.isArray(root));
					if(ctx) assert.deepEqual((await check(ctx)).filter(issue=>issue.blocking),[],code);
				}
			}
		}
	});
}
