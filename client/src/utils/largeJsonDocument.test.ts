import {restorePage} from "./largeJsonHistory.ts";
import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import http from "../http/defaultInstance.ts";
import {LargeJsonDocument} from "./largeJsonDocument.ts";
import {MiB} from "./jsonPages.ts";
import {CloudRevisionConflict,rememberSource} from "./jsonPageCache.ts";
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

test("a conflict preserves exact drafts and never splices a newer cloud range into a copy",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap("9007199254740993"));
	t.mock.method(http,"put",async()=>({success:false,code:409}));
	t.mock.method(http,"get",async()=>({success:true,result:{text:"456",revision:2}}));
	await assert.rejects(doc.writeChanges(()=>assert.fail()),CloudRevisionConflict);
	assert.equal(await (await doc.recoveryCopy()).text(),"[9007199254740993,2]");
	const uncached=new LargeJsonDocument("test",{...doc.meta});
	uncached.edit(0,doc.wrap("123"));
	await assert.rejects(uncached.recoveryCopy(),CloudRevisionConflict);
	uncached.edit(0,doc.wrap("123,"));
	uncached.edit(1,doc.wrap("456"));
	assert.deepEqual(JSON.parse(await uncached.draftBackup().text()),{
		id:"test",revision:1,changes:[{index:0,text:doc.wrap("123,")},{index:1,text:doc.wrap("456")}]
	});
	assert.equal(uncached.dirty,true);
});

test("recovery reuses confirmed ranges after nine saves and a conflict",async t=>{
	const base=fixture(t);
	const meta={...base.meta,parts:10};
	rememberSource(meta,new Blob([JSON.stringify(Array(10).fill(0))]),Array.from({length:10},(_,i)=>[2*i+1,2*i+2]));
	const doc=new LargeJsonDocument("test",meta);
	t.mock.method(http,"put",async (_url:string,{revision}:{revision:number})=>revision===10
		? {success:false,code:409} : {success:true,result:{...meta,revision:revision+1}});
	const get=t.mock.method(http,"get",async()=>({success:true,result:{text:"999",revision:11}}));
	const values=Array.from({length:10},(_,i)=>"中文😀"+i);
	for(const [i,value] of values.entries()) doc.edit(i,doc.wrap(JSON.stringify(value)));
	await assert.rejects(doc.writeChanges(()=>{}),CloudRevisionConflict);
	const reads=get.mock.callCount();
	assert.deepEqual(JSON.parse(await (await doc.recoveryCopy()).text()),values);
	assert.equal(get.mock.callCount(),reads);
	assert.equal(doc.dirty,true);
});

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

test("structured search follows global non-overlapping hits across pages and from a caret",async t=>{
	const doc=fixture(t);
	doc.edit(0,doc.wrap('"aaaa"'));
	const cursor={index:0,offset:2,length:0};
	for(const regexp of [false,true]) {
		const options={regexp,caseSensitive:true,wholeWord:false};
		assert.deepEqual(await doc.find("aa",cursor,()=>{},false,options),{index:0,offset:3,length:2});
	}
	doc.setSpace(0);
	doc.edit(0,"[1]");
	doc.edit(1,"[1,1,1]");
	assert.equal(await doc.count("1,1",()=>{}),2);
	assert.deepEqual(await doc.find("1,1",undefined,()=>{},true),{index:1,offset:2,length:3});
	assert.deepEqual(await doc.highlights(1,"1,1,1","1,1",{regexp:false,caseSensitive:true,wholeWord:false}),[{offset:2,length:3}]);
	await doc.replace("1,1","2",undefined,()=>{});
	assert.equal(await doc.inner(1),"1,2");
});

test("bounded raw regexes see real word and line boundaries and span UTF-8 fragments",async t=>{
	const original=fixture(t);
	const pieces=['"a','b','12','3ab','123"'];
	const meta={...original.meta,array:false,parts:pieces.length};
	let offset=0;
	rememberSource(meta,new Blob(pieces),pieces.map(piece=>[offset,offset+=piece.length]));
	const doc=new LargeJsonDocument("raw",meta);
	const options={regexp:true,caseSensitive:true,wholeWord:false};
	for(const query of ["a$","^b","\\bb","a\\b"]) assert.equal(await doc.count(query,()=>{},options),0);
	for(const query of ["[a][b]","\\d\\d\\d"]) assert.equal(await doc.count(query,()=>{},options),2);
	for(const query of ["ab[0-9]{3}","a.\\d{2,3}","ab123"]) {
		assert.deepEqual(await doc.find(query,undefined,()=>{},true,options),{index:3,offset:1,length:5});
		assert.equal(await doc.count(query,()=>{},options),2);
		assert.deepEqual(await doc.find(query,undefined,()=>{},false,options),{index:0,offset:1,length:5});
	}
});

test("a partial selection cannot shift repeated matches or authorize an overlapping replacement",async t=>{
	const doc=fixture(t);
	doc.setSpace(0);
	for(const regexp of [false,true]) {
		const options={regexp,caseSensitive:true,wholeWord:false};
		doc.edit(0,'["aaaa"]');
		const hit=await doc.find("aa",{index:0,offset:1,length:1},()=>{},false,options);
		assert.deepEqual(hit,{index:0,offset:3,length:2});
		await assert.rejects(doc.replace("aa","X",{index:0,offset:2,length:2},()=>{},options),/重新查找/);
		await doc.replace("aa","X",hit,()=>{},options);
		assert.equal(await doc.inner(0),'"aaX"');
	}
});

test("visible regex highlights near the end do not read an unrelated prefix",async t=>{
	const meta={...fixture(t).meta,array:false,parts:100};
	const options={regexp:true,caseSensitive:true,wholeWord:false};
	const reads:number[]=[];
	t.mock.method(http,"get",async(url:string)=>{
		reads.push(Number(url.split("/").at(-1)));
		return {success:true,result:{text:"x".repeat(32)+"abxxx",revision:meta.revision}};
	});
	for(const query of ["[a]","ab","a[b]","\\w{2}z"]) {
		const doc=new LargeJsonDocument("cloud",meta);
		reads.length=0;
		const hits=await Promise.all([97,98,99].map(i=>doc.highlights(i,"x".repeat(32)+"abxxx",query,options)));
		assert.ok(reads.length<=6 && reads.every(i=>i>=95),query+" fetched "+reads.length+" pages");
		for(const spans of hits) assert.deepEqual(spans,query.includes("z")?[]:[{offset:32,length:query==="[a]"?1:2}]);
	}
});

test("ambiguous cross-page highlights defer until explicit count instead of guessing the phase",async t=>{
	const meta={...fixture(t).meta,array:false,parts:100};
	const options={regexp:true,caseSensitive:true,wholeWord:false};
	const get=t.mock.method(http,"get",async()=>({success:true,result:{text:"aaaaa",revision:meta.revision}}));
	const doc=new LargeJsonDocument("cloud",meta);
	let deferred=false;
	const visible=()=>doc.highlights(99,"aaaaa","aa",options,undefined,()=>{deferred=true;});
	assert.deepEqual(await visible(),[]);
	assert.ok(deferred);
	assert.ok(get.mock.callCount()<=5);
	assert.equal(await doc.count("aa",()=>{},options),250);
	deferred=false;
	assert.deepEqual(await visible(),[{offset:0,length:1},{offset:1,length:2},{offset:3,length:2}]);
	assert.equal(deferred,false);
});

test("previous skips a hit spanning the caret, but revisits it on wrap",async t=>{
	const doc=fixture(t);
	doc.setSpace(0);
	doc.edit(0,"[1,1,1]");
	doc.edit(1,"[1,1]");
	const caret={index:1,offset:0,length:0};
	assert.deepEqual(await doc.find("1,1",caret,()=>{},true),{index:0,offset:0,length:3});
	doc.edit(0,"[1]");
	assert.deepEqual(await doc.find("1,1",caret,()=>{},true),{index:0,offset:0,length:3,protected:true});
	const meta={...doc.meta,array:false,parts:4};
	rememberSource(meta,new Blob(['"abcabc"']),[[0,5],[5,6],[6,7],[7,8]]);
	const raw=new LargeJsonDocument("raw",meta);
	for(const regexp of [false,true]) {
		const options={regexp,caseSensitive:true,wholeWord:false};
		assert.deepEqual(await raw.find("abc",{...caret,index:2},()=>{},true,options),{index:0,offset:1,length:3});
		assert.deepEqual(await raw.find("abc",{...caret,index:3},()=>{},true,options),{index:0,offset:4,length:3});
	}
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

test("raw searches consume a cross-block match once in both directions and highlights",async t=>{
	const doc=fixture(t);
	for(const pieces of [['"a','aa"'],['"a','a','a','aa','aa"']]) {
		const meta={...doc.meta,array:false,parts:pieces.length};
		let start=0;
		rememberSource(meta,new Blob(pieces),pieces.map(text=>[start,start+=text.length]));
		const raw=new LargeJsonDocument("raw-repeat",meta);
		const query=pieces.length===2?"aa":"aaa";
		const first={index:0,offset:1,length:query.length};
		const last=pieces.length===2?first:{index:3,offset:0,length:3};
		assert.deepEqual(await raw.find(query,undefined,()=>{},true),last);
		assert.equal(await raw.count(query,()=>{}),pieces.length===2?1:2);
		assert.deepEqual(await raw.find(query,first,()=>{}),last);
		assert.deepEqual(await raw.find(query,last,()=>{},true),first);
		assert.deepEqual(await raw.highlights(1,pieces[1],query,{caseSensitive:true,regexp:false,wholeWord:false}),[{offset:0,length:1}]);
		assert.equal(await raw.count(query,()=>{}),pieces.length===2?1:2);
	}
	const meta={...doc.meta,array:false,parts:2};
	rememberSource(meta,new Blob(['"aaaa"']),[[0,3],[3,6]]);
	const raw=new LargeJsonDocument("raw-cursor",meta);
	assert.deepEqual(await raw.find("aa",{index:0,offset:2,length:0},()=>{}),{index:1,offset:0,length:2});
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

test("two-digit replacement references fall back to one digit like String.replace",async t=>{
	const doc=fixture(t);
	for(const query of ["(a)(z)?","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)"]) {
		const text='"abcdefghij"';
		doc.edit(0,doc.wrap(text));
		const replacement="$10-$01-$20-$00-$99-$$10";
		await doc.replace(query,replacement,undefined,()=>{},{caseSensitive:true,regexp:true,wholeWord:false});
		assert.equal(await doc.inner(0),text.replace(new RegExp(query,"gu"),replacement));
	}
});

test("raw whole-word search includes both adjacent Unicode code points and preserves offsets",async t=>{
	const doc=fixture(t);
	const pieces=['"foo','bar ','bar','𐐀','bar ','bar"'];
	const ranges:[number,number][]=[];
	let start=0;
	for(const text of pieces) ranges.push([start,start+=new Blob([text]).size]);
	const meta={...doc.meta,array:false,parts:pieces.length,bytes:start};
	rememberSource(meta,new Blob(pieces),ranges);
	const raw=new LargeJsonDocument("raw-words",meta);
	const whole={caseSensitive:true,regexp:false,wholeWord:true};
	assert.equal(await raw.count("bar",()=>{},whole),1);
	assert.equal(await raw.count("foobar",()=>{},whole),1);
	for(const backward of [false,true]) {
		assert.deepEqual(await raw.find("bar",undefined,()=>{},backward,whole),{index:5,offset:0,length:3});
	}
	assert.deepEqual(await raw.highlights(1,pieces[1],"bar",whole),[]);
	assert.deepEqual(await raw.highlights(5,pieces[5],"bar",whole),[{offset:0,length:3}]);
});
