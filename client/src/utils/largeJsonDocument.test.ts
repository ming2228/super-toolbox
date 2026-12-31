import {restorePage} from "./largeJsonHistory.ts";
import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import http from "../http/defaultInstance.ts";
import {LargeJsonDocument} from "./largeJsonDocument.ts";
import {MiB} from "./jsonPages.ts";
import {rememberSource} from "./jsonPageCache.ts";
import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import {InvalidDraft} from "./jsonAutosave.ts";
import type {TextJob} from "./jsonCompute.ts";

function fixture(t:TestContext) {
	const meta = {parts:2,array:true,object:false,bytes:220*MiB,revision:1};
	rememberSource(meta,new Blob(["[1,2]"]),[[1,2],[3,4]]);
	Object.defineProperty(globalThis,"window",{configurable:true,value:Object.assign(new EventTarget(),{location:{hostname:"localhost"}})});
	t.after(()=>Reflect.deleteProperty(globalThis,"window"));
	t.mock.method(http,"post",async (_url:string,job:TextJob)=>{
		if (job.op === "search") return {success:true,result:{offset:job.text.indexOf(job.query)}};
		JSON.parse(job.text);
		return {success:true,result:job.op === "format" ? {text:formatJsonWhitespace(job.text,job.space)} : {}};
	});
	return new LargeJsonDocument("test",meta);
}

test("continuous edits materialize lazily and preserve the latest draft across an in-flight save",async t=>{
	const doc = fixture(t);
	let reads = 0;
	doc.edit(0,()=>{reads++;return doc.wrap("12345678901234567890");});
	assert.equal(reads,0);
	const writes:string[] = [];
	t.mock.method(http,"put",async (_url:string,body:{text:string;revision:number})=>{
		if (!_url.includes("/chunks/")) return {success:true,result:{}};
		writes.push(body.text);
		if (writes.length===1) doc.edit(0,()=>doc.wrap("456"));
		return {success:true,result:{...doc.meta,revision:body.revision+1}};
	});
	await doc.writeChanges(()=>{});
	assert.equal(doc.dirty,true);
	assert.equal(await doc.inner(0),"456");
	await doc.writeChanges(()=>{});
	assert.equal(doc.dirty,false);
	assert.deepEqual(writes,["12345678901234567890","456"]);
	assert.equal(doc.meta.revision,3);
	assert.equal(await doc.inner(1),"  2");
	await doc.check(0);
	const match = await doc.find("456",undefined,()=>{});
	assert.deepEqual(match,{index:0,offset:0,length:3});
	assert.deepEqual(await doc.find("456",match,()=>{}),match);
});

test("edited blocks may grow past 1 MiB and the entire batch pauses above 8 MiB of compact UTF-8",async t=>{
	const doc = fixture(t);
	const writes:string[] = [];
	t.mock.method(http,"put",async (_url:string,body:{text:string;revision:number})=>{
		if (!_url.includes("/chunks/")) return {success:true,result:{}};
		writes.push(body.text);
		return {success:true,result:{...doc.meta,revision:body.revision+1}};
	});
	doc.edit(0,'["'+'x'.repeat(MiB)+'"]');
	doc.edit(1,'["'+'中'.repeat(3*MiB)+'"]');
	await assert.rejects(doc.writeChanges(()=>{}),e=>e instanceof InvalidDraft && /8 MiB/.test(e.message));
	assert.equal(writes.length,0);
	assert.ok(doc.dirty);
	doc.edit(1,"[2]");
	await doc.reformat(4);
	await doc.writeChanges(()=>{});
	assert.equal(writes.length,1);
	assert.equal(writes[0].length,MiB+2);
	assert.equal(doc.dirty,false);
});

test("a cold full-text search skips non-matches and reports formatted offsets",async t=>{
	const doc = fixture(t);
	const seen:number[] = [];
	assert.deepEqual(await doc.find("2",undefined,i=>seen.push(i)),{index:1,offset:2,length:1});
	assert.deepEqual(seen,[0,1]);
	assert.deepEqual(await doc.find("  1",undefined,()=>{}),{index:0,offset:0,length:3});
});

test("switching views preserves edge newlines and checks recycled drafts",async t=>{
	const doc=fixture(t);
	for (const indent of [0,2]) {
		doc.setSpace(indent);
		doc.edit(0,doc.wrap("\n1,\n2\n"));
		assert.equal(await doc.inner(0),"\n1,\n2\n");
		assert.ok(doc.validDrafts());
		doc.edit(1,doc.wrap("3,"));
		assert.equal(doc.validDrafts(),false);
		doc.edit(1,doc.wrap("3"));
		assert.ok(doc.validDrafts());
	}
});

test("reverse navigation wraps and single replacement uses the selected UTF-16 offset",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"x"'));
	doc.edit(1,doc.wrap('"😀xx"'));
	const last=await doc.find("x",undefined,()=>{},true);
	assert.deepEqual(last,{index:1,offset:4,length:1});
	const previous=await doc.find("x",last,()=>{},true);
	assert.deepEqual(previous,{index:1,offset:3,length:1});
	const first=await doc.find("x",previous,()=>{},true);
	assert.deepEqual(first,{index:0,offset:1,length:1});
	assert.deepEqual(await doc.find("x",first,()=>{},true),last);
	assert.deepEqual(await doc.find("x",last,()=>{}),first);
	const result=await doc.replace("x","$&",last,()=>{});
	assert.equal(result.count,1);
	assert.deepEqual(result.pages,new Map([[1,doc.wrap('"😀x$&"')]]));
	assert.equal(await restorePage(result.pages.get(1)!,result.changes[0],false),doc.wrap('"😀xx"'));
	await assert.rejects(doc.replace("x","",last,()=>{}),/重新查找/);
	assert.equal(await doc.inner(1),'"😀x$&"');
});

test("replace all includes cold pages and drafts, preserving literal replacements",async t=>{
	const doc=fixture(t);
	doc.edit(1,()=>doc.wrap('"1111"'));
	const result=await doc.replace("1","12",undefined,()=>{});
	assert.equal(result.count,5);
	assert.deepEqual(result.pages,new Map([[0,doc.wrap("  12")],[1,doc.wrap('"12121212"')]]));
	assert.equal(await doc.inner(0),"  12");
	await doc.replace("12","0",undefined,()=>{});
	await doc.replace("00","$&",undefined,()=>{});
	assert.equal(await doc.inner(1),'"$&$&"');
	assert.ok(doc.dirty);
});

test("invalid, cancelled and concurrent replacements never commit the first page",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"2"'));
	await assert.rejects(doc.replace("2","x",undefined,()=>{}));
	assert.equal(await doc.inner(0),'"2"');
	await assert.rejects(doc.replace("2","3",undefined,i=>{if(i===1) throw Error("取消");}),/取消/);
	assert.equal(await doc.inner(0),'"2"');
	await assert.rejects(doc.replace("2","3",undefined,i=>{if(i===1) doc.edit(1,doc.wrap("42"));}),/变化/);
	assert.equal(await doc.inner(0),'"2"');
	assert.equal(await doc.inner(1),"42");
});

test("raw read-only searches include matches spanning multiple fragments",async t=>{
	const doc=fixture(t);
	const meta={...doc.meta,array:false,parts:3};
	rememberSource(meta,new Blob(['"abcde"']),[[0,2],[2,3],[3,7]]);
	const raw=new LargeJsonDocument("test",meta);
	for (const backward of [false,true]) {
		assert.deepEqual(await raw.find("abcd",undefined,()=>{},backward),{index:0,offset:1,length:4});
		assert.equal(await raw.find('e""a',undefined,()=>{},backward),undefined);
	}
	await assert.rejects(raw.replace("a","b",undefined,()=>{}),/只读/);
});

test("dense matches stay literal and oversized expansions leave drafts unchanged",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"'+ "x".repeat(65536) +'"'));
	await assert.rejects(doc.replace("x","y".repeat(1024),undefined,()=>{}),/分批替换/);
	await assert.rejects(doc.replace("x","中".repeat(43),undefined,()=>{}),/8 MiB/);
	const result=await doc.replace("xx","",undefined,()=>{});
	assert.equal(result.count,32768);
	assert.equal(await doc.inner(0),'""');
});

test("a cancellation during final validation leaves a clean document clean",async t=>{
	const doc=fixture(t);
	let cancelled=false;
	t.mock.method(http,"post",async (_url:string,job:TextJob)=>{
		if (job.op==="search") return {success:true,result:{offset:job.text.indexOf(job.query)}};
		if (job.op==="format" && job.space===0) cancelled=true;
		return {success:true,result:{text:job.text}};
	});
	await assert.rejects(doc.replace("2","3",undefined,()=>{if(cancelled) throw Error("取消");}),/取消/);
	assert.equal(doc.dirty,false);
	assert.equal(await doc.inner(1),"2");
});

test("search starts at a cursor, honors case and Unicode word boundaries, and counts visible matches", async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"Name NAME Name1"'));
	doc.edit(1,doc.wrap('"姓名 姓名单独"'));
	const whole={caseSensitive:false,regexp:false,wholeWord:true};
	const cursor={index:0,offset:5,length:0};
	assert.deepEqual(await doc.find("name",cursor,()=>{},false,whole),{index:0,offset:6,length:4});
	assert.deepEqual(await doc.find("name",cursor,()=>{},true,whole),{index:0,offset:1,length:4});
	assert.equal(await doc.count("name",()=>{},whole),2);
	assert.equal(await doc.count("姓名",()=>{},whole),1);
	assert.equal(await doc.count("name",()=>{},{...whole,caseSensitive:true}),0);
	assert.deepEqual(await doc.highlights(0,await doc.inner(0),"Name",whole),[{offset:1,length:4},{offset:6,length:4}]);
});

test("root delimiters, comma and literal multi-page matches are searchable but protected", async t=>{
	const doc=fixture(t);
	assert.deepEqual(await doc.find("[",undefined,()=>{}),{index:-1,offset:0,length:1});
	assert.deepEqual(await doc.find("]",undefined,()=>{},true),{index:2,offset:0,length:1});
	const q="1,\n  2";
	const found=await doc.find(q,undefined,()=>{});
	assert.deepEqual(found,{index:0,offset:2,length:6,protected:true});
	assert.equal(await doc.count(",",()=>{}),1);
	assert.equal(await doc.count(q,()=>{}),1);
	await assert.rejects(doc.replace(q,"0",found,()=>{}),/分隔符/);
	assert.equal(doc.dirty,false);
});

test("regular expressions return the matched UTF-16 length, handle groups, and skip empty matches",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"😀ID:123"'));
	doc.edit(1,doc.wrap('"id:9"'));
	const re={caseSensitive:false,regexp:true,wholeWord:false};
	const q="id:(\\d+)";
	const hit=await doc.find(q,undefined,()=>{},false,re);
	assert.deepEqual(hit,{index:0,offset:3,length:6});
	assert.equal(await doc.count("(?=.)",()=>{},re),0);
	assert.equal(await doc.count(q,()=>{},re),2);
	await doc.replace(q,"No.$1",hit,()=>{},re);
	assert.equal(await doc.inner(0),'"😀No.123"');
	await doc.replace("id:(?<n>\\d+)","No.$<n>",undefined,()=>{},re);
	assert.equal(await doc.inner(1),'"No.9"');
	await assert.rejects(doc.count("(",()=>{},re),SyntaxError);
});
