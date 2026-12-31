import assert from "node:assert/strict";
import {test} from "node:test";
import {applicationRisk} from "./applicationRisk.ts";
import type {SampleReport} from "../../utils/jsonSampleDiagnostics.ts";

const report:SampleReport={stage:"transform",total:100,replay:0,unsupported:0,handled:0,error:0,reasons:[]};
const base={reports:[report],plans:["过滤 · 跳过","排序 · 跳过","转换 · 可使用 AST"],warnings:[]};
test("normal execution and locally handled exceptions do not prompt",()=>{
	assert.equal(applicationRisk(base),undefined);
	assert.equal(applicationRisk({...base,reports:[{...report,handled:10}]}),undefined);
});
test("a single replay prompts with cause and most frequent relevant line",()=>{
	const risk=applicationRisk({...base,reports:[{...report,replay:1,reasons:[
		{kind:"handled",line:3,count:5,reason:"已处理"},
		{kind:"replay",line:9,count:1,reason:"JSON 解析失败"}
	]}]});
	assert.deepEqual(risk?.target,{stage:"transform",line:9});
	assert.match(risk!.details.join(""),/99.0%/);
	assert.match(risk!.advice.join(""),/解析前/);
	assert.equal(risk?.slow,false);
});
test("high replay, missing diagnostics, unsupported or over-limit steps prompt",()=>{
	assert.ok(applicationRisk({...base,reports:[{...report,replay:50}]})?.slow);
	assert.ok(applicationRisk({...base,reports:undefined,warnings:null}));
	assert.ok(applicationRisk({...base,plans:["过滤 · 原语言 · 第 2 行 · 语法或调用暂不支持"]})?.slow);
	assert.ok(applicationRisk({...base,plans:[],warnings:["排序脚本超过 128 条语句上限"]})?.advice.join("").includes("分批"));
});
