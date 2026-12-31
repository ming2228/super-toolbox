import assert from "node:assert/strict";
import {test} from "node:test";
import {EditorState} from "@codemirror/state";
import {javascript} from "@codemirror/lang-javascript";
import {php} from "@codemirror/lang-php";
import {python} from "@codemirror/lang-python";
import {StreamLanguage,type StreamParser} from "@codemirror/language";
import {lua} from "@codemirror/legacy-modes/mode/lua";
import {ruby} from "@codemirror/legacy-modes/mode/ruby";
import {LosslessNumber} from "lossless-json";
import type {Language} from "./scriptEngine.ts";
import {hintAt,signatureAt,type HintContext} from "./scriptHints.ts";

const modes={
	javascript:javascript(),typescript:javascript({typescript:true}),python:python(),php:php({plain:true}),
	lua:StreamLanguage.define(lua as unknown as StreamParser<unknown>),
	ruby:StreamLanguage.define(ruby as unknown as StreamParser<unknown>)
};
const source='[{"id":9007199254740993},{},{"id":null}]';
function hover(code:string,ctx:Partial<HintContext>={}) {
	const language=ctx.language??"javascript";
	const state=EditorState.create({doc:code.replace("|",""),extensions:[modes[language]]});
	return hintAt(state,code.indexOf("|"),{source,pipeline:true,language,...ctx})?.lines;
}

const cases=[
	["javascript","item.i|d",'dayjs("2026").a|dd(1, "day")',"unit"],
	["typescript","item?.i|d",'Decimal.s|um(1, 2)',"...values"],
	["python",'item.get("i|d")','Decimal("1").q|uantize(1)',"unit"],
	["php","$item->i|d",'decimal("1")->a|dd(2)',"$other"],
	["ruby",'item["i|d"]','BigDecimal("1").r|ound(2)',"digits"],
	["lua","item.i|d",'os.d|ate("a,b", 1)',"timestamp"]
] as const;
for(const [language,path,call,param] of cases) {
	test(language+" sample paths, library docs and active parameter",()=>{
		const lines=hover(path,{language})!;
		assert.equal(lines[0],path.replace("|","")+" · number | null");
		assert.equal(lines[1],"样本 3 · 缺失 1 · null 1");
		assert.match(lines[2],/9007199254740993/);
		assert.match(hover(call,{language})![2],/return/);
		const doc=call.replace("|","");
		const state=EditorState.create({doc,extensions:[modes[language]]});
		const sig=signatureAt(state,doc.length-1,language)!;
		assert.equal(sig.params[sig.active],param);
		assert.equal(signatureAt(state,doc.length,language),undefined);
	});
}

test("database samples stay precise and isolated from the source",()=>{
	const samples={row:[{id:new LosslessNumber("2.3000")},{}, {id:null}]};
	assert.equal(hover("row.i|d",{samples})![2],"样本值 2.3000，null");
	assert.equal(hover('rawRow.i|d',{fields:[],samples})![0],"rawRow.id · 暂无完整样本");
	assert.equal(hover("row.toStr|ing",{samples})![1],"样本 3 · 缺失 3 · null 0");
});

test("prefix drops incomplete rows and avoids inventing a total length",()=>{
	const source='[{"id":5},{"id":"'+"x".repeat(40000)+'"}]';
	assert.equal(hover("item.i|d",{source})![1],"样本 1 · 缺失 0 · null 0");
	assert.match(hover("len|gth",{source})![0],/暂无完整样本/);
	assert.equal(hover("va|lue",{source:'{"a":1,"b":null}'})![1],"样本 2 · 缺失 0 · null 1");
});

test("whole-document callbacks, nested paths and Lua's one-based index",()=>{
	assert.equal(hover("data.map(x=>x.i|d)",{pipeline:false})![1],"样本 3 · 缺失 1 · null 1");
	assert.equal(hover("data[1].i|d",{pipeline:false,language:"lua"})![2],"样本值 9007199254740993");
	assert.equal(hover('item["a"].b|b',{source:'[{"a":{"bb":5}}]'})![2],"样本值 5");
});

test("ignore comments, literal contents and unrelated methods",()=>{
	assert.equal(hover("// item.i|d"),undefined);
	assert.equal(hover('"item.i|d"'),undefined);
	assert.equal(hover("obj.a|dd(1)"),undefined);
	const doc='dayjs().add(Math.max(1,2) /* , */ , ';
	const state=EditorState.create({doc,extensions:[javascript()]});
	assert.equal(signatureAt(state,doc.length,"javascript")?.active,1);
});

test("object literal colons do not hide input variables or calls",()=>{
	assert.equal(hover("return {name:it|em.id}")![1],"样本 3 · 缺失 0 · null 0");
	assert.match(hover("return {n:deci|mal(1)}")![0],/decimal\(value\)/);
});
