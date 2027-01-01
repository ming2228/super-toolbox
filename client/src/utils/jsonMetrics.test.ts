import {test} from "node:test";
import assert from "node:assert/strict";
import {measureMembers} from "./jsonMetrics.ts";
import {indexJson,MiB} from "./jsonPages.ts";
import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import {loadMetrics} from "./largeJson.tsx";
import http from "../http/defaultInstance.ts";
import {samplePipeline} from "./jsonSamplePipeline.ts";

test("stopping preview cancels bounded cloud metrics lookup before starting the worker",async t=>{
	const controller=new AbortController();
	const file={id:"a",content:"",name:"a.json",updatedAt:1,large:{parts:2,array:true,object:false,bytes:20,revision:7}};
	const request=t.mock.method(http,"get",async(url:string,_args:unknown,config:{signal:AbortSignal;timeout:number})=>{
		assert.match(url,/\/metrics$/);
		assert.equal(config.signal,controller.signal);
		assert.ok(config.timeout>0 && Number.isFinite(config.timeout));
		await new Promise(resolve=>config.signal.addEventListener("abort",resolve,{once:true}));
		return {success:false,message:"canceled"};
	});
	const preview=()=>samplePipeline(file,{lang:"javascript",filter:"return true",sort:"",transform:"",desc:false},controller.signal);
	const pending=preview();
	controller.abort(Error("已停止预览"));
	await assert.rejects(pending,/已停止预览/);
	await assert.rejects(preview(),/已停止预览/);
	assert.equal(request.mock.callCount(),1);
});

test("member counts preserve duplicate keys, escaped punctuation and empty containers",async()=>{
	assert.deepEqual(measureMembers(" \t\r\n"),[0,0]);
	const tricky = JSON.stringify('",]\\[,{🍊}');
	for (const [open,inner,close,count] of [
		["[",tricky + ',{},[ ],[0,{"a":[null,{}]}],false',"]",5],
		["{",'"a":[], "a": {"x":{}}, ' + tricky + ':12345678901234567890',"}",3]
	] as const) {
		const text = open+inner+close;
		const pair = [count,formatJsonWhitespace(text,2).split("\n").length-2];
		assert.deepEqual(measureMembers(inner),pair);
		assert.deepEqual((await indexJson(new Blob([text]),()=>{})).metrics,[pair]);
	}
});

test("a split at the previous comma carries all nested lines into the next block",async()=>{
	const blob = new Blob(['[0,"',"x".repeat(MiB-10),'",{"a":[1,2]},[]]']);
	const index = await indexJson(blob,()=>{});
	assert.deepEqual(index.metrics,[[2,2],[2,7]]);
	assert.deepEqual((await indexJson(new Blob(['["',"x".repeat(MiB),'"]']),()=>{})).metrics,undefined);
});

test("cloud metrics must match the revision and block count, cached pairs are isolated",async t=>{
	const meta = {parts:2,array:true,object:false,bytes:20,revision:7};
	const metrics:[number,number][] = [[1,1],[3,4]];
	const response = {...meta,metrics};
	const request = t.mock.method(http,"get",async(url:string)=>{
		assert.match(url,/\/jsonEditor\/large\/a%2Fb\/metrics$/);
		return {success:true,result:response};
	});
	const copy = await loadMetrics("a/b",response);
	copy[0][0]++;
	assert.equal(metrics[0][0],1);
	assert.equal(request.mock.callCount(),0);
	assert.deepEqual(await loadMetrics("a/b",meta),metrics);
	await assert.rejects(loadMetrics("a/b",{...meta,revision:6}),/变更/);
	await assert.rejects(loadMetrics("a/b",{...meta,parts:3}),/统计无效/);
});

test("legacy disk counts use matching native ranges and only read modified blocks",async t=>{
	const {listLocal,writeLocal,removeLocal} = await import("./jsonLocal.ts");
	Object.assign(globalThis,{window:{location:new URL("http://localhost/")}});
	t.after(()=>{ Reflect.deleteProperty(globalThis,"window"); });
	const index = {array:true,object:false,ranges:[[1,2],[3,4],[5,6]]};
	const meta = {index,version:1,changed:[],prefs:{},updatedAt:1,bytes:7};
	const row = {id:"legacy",name:"file.json",size:7,revision:1,meta};
	const ok = (result:unknown)=>({success:true,result});
	const reads:number[] = [];
	let mismatch = true;
	t.mock.method(http,"get",async(url:string,args:{offset:number})=>{
		if (url.endsWith("/files")) return ok([row]);
		if (url.endsWith("/index")) return ok({...index,metrics:[[1,1],[1,1],[1,1]],object:mismatch});
		assert.ok(url.endsWith("/read"));
		reads.push(args.offset);
		return ok({data:btoa("1")});
	});
	t.mock.method(http,"delete",async()=>ok(true));
	const [file] = await listLocal();
	const changed = await writeLocal(file.id,1,"{},[1]");
	reads.length = 0;
	mismatch = false;
	assert.deepEqual(await loadMetrics(file.id,changed.large!),[[1,1],[2,4],[1,1]]);
	assert.deepEqual(reads,[3]);
	await removeLocal(file.id);
	row.id = "other";
	mismatch = true;
	const [other] = await listLocal();
	reads.length = 0;
	assert.deepEqual(await loadMetrics(other.id,other.large!),[[1,1],[1,1],[1,1]]);
	assert.deepEqual(reads,[1,3,5]);
	await removeLocal(other.id);
});
