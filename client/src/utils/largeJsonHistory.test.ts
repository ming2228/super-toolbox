import http from "../http/defaultInstance.ts";
import {LargeJsonDocument} from "./largeJsonDocument.ts";
import {rememberSource} from "./jsonPageCache.ts";
import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import type {TextJob} from "./jsonCompute.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {historyLimit,pageChange,restorePage} from "./largeJsonHistory.ts";
import {historyFor,preparePageRestore,recordPages,reformatHistory,setHistory} from "./jsonPreferences.ts";

test("large page changes stay reversible beyond the previous cap and across revision updates",async t=>{
	Object.defineProperty(globalThis,"window",{configurable:true,value:new EventTarget()});
	t.after(()=>Reflect.deleteProperty(globalThis,"window"));
	const id="test-page-history";
	const before='["a","'+ "x".repeat(550000)+'","😀"]';
	const after='["a","😀"]';
	recordPages(id,[pageChange(2,before,after)],1);
	assert.equal(await restorePage(after,historyFor(id).steps[0].pages![0],false),before);
	setHistory(id,{...historyFor(id),version:"2"});
	recordPages(id,[pageChange(2,after,'["a"]')],2);
	assert.equal(historyFor(id).position,2);
	setHistory(id,{...historyFor(id),position:1});
	recordPages(id,[pageChange(2,after,'["😀"]')],2);
	const h=historyFor(id);
	assert.equal(h.steps.length,2);
	assert.equal(await restorePage(after,h.steps[1].pages![0],true),'["😀"]');
	await assert.rejects(restorePage("[]",h.steps[1].pages![0],false));
	for(let i=0;i<110;i++) recordPages(id,[pageChange(1,"a","b")],2);
	assert.equal(historyFor(id).steps.length,100);
	const huge="a".repeat(historyLimit/2+1)+"\ud800";
	recordPages(id,[pageChange(1,huge,"")],2);
	const step=historyFor(id).steps[0].pages![0];
	assert.equal(historyFor(id).steps.length,1);
	assert.ok(step.before instanceof Blob);
	assert.equal(await restorePage("",step,false),huge);
	assert.equal(await restorePage(huge,step,true),"");
});

test("same-length repartitioned pages cannot receive a patch for another record",async t=>{
	Object.defineProperty(globalThis,"window",{configurable:true,value:new EventTarget()});
	const id="repartitioned";
	t.after(()=>{ setHistory(id); Reflect.deleteProperty(globalThis,"window"); });
	const change=pageChange(1,"[32,11]","[39,11]");
	await assert.rejects(restorePage("[32,44]",change,true),/分块内容/);
	await assert.rejects(restorePage("[39,44]",change,false),/分块内容/);
	await assert.rejects(restorePage('["\ud801",9]',pageChange(0,'["\ud800",2]','["\ud800",9]'),false),/分块内容/);
	recordPages(id,[pageChange(0,"[1]","[2]"),change],1);
	recordPages(id,[pageChange(0,"[2]","[3]")],1);
	setHistory(id,{...historyFor(id),position:1});
	const history=historyFor(id);
	await assert.rejects(preparePageRestore(id,history,false,2,async()=>{throw Error("读取失败");}),/读取失败/);
	assert.equal(historyFor(id),history);
	await assert.rejects(preparePageRestore(id,history,false,2,async i=>i?"[39,44]":"[2]"),/分块内容/);
	assert.equal(historyFor(id).position,0);
	assert.equal(historyFor(id).steps.length,1);
	assert.equal((await preparePageRestore(id,historyFor(id),true,2,async()=>"[2]")).get(0),"[3]");
	await assert.rejects(preparePageRestore(id,historyFor(id),true,0,async()=>assert.fail()),/分块内容/);
	assert.equal(historyFor(id).steps.length,0);
});

test("reformat rebases both saved and edited presentation without changing source content",async t=>{
	const id="saved-presentation";
	Object.defineProperty(globalThis,"window",{configurable:true,value:Object.assign(new EventTarget(),{location:{hostname:"localhost"}})});
	t.after(()=>{ setHistory(id); Reflect.deleteProperty(globalThis,"window"); });
	const meta={parts:1,array:true,object:false,bytes:8,revision:1};
	rememberSource(meta,new Blob(["[712,34]"]),[[1,7]]);
	t.mock.method(http,"post",async (_url:string,job:TextJob)=>{
		if(job.op!=="format") assert.fail();
		return {success:true,result:{text:formatJsonWhitespace(job.text,job.space)}};
	});
	t.mock.method(http,"put",async()=>({success:true,result:{...meta,revision:2}}));
	const doc=new LargeJsonDocument(id,meta);
	const before="[\n   712,  34\n]",after=before.replace("7","");
	doc.edit(0,after);
	recordPages(id,[pageChange(0,before,after)],1);
	await doc.writeChanges(updated=>setHistory(id,{...historyFor(id),version:String(updated.revision)}));
	assert.equal(historyFor(id).version,"2");
	assert.equal(doc.dirty,false);
	const undo=()=>preparePageRestore(id,historyFor(id),false,1,i=>doc.page(i));
	assert.equal((await undo()).get(0),before);
	const rebased=await reformatHistory(historyFor(id),2,i=>doc.page(i));
	await doc.reformat(2);
	setHistory(id,rebased);
	assert.equal(await doc.page(0),"[\n  12,\n  34\n]");
	assert.equal((await undo()).get(0),"[\n  712,\n  34\n]");
	assert.equal(historyFor(id).steps.length,1);
	assert.deepEqual(JSON.parse(await doc.page(0)),[12,34]);
});

test("oversized indentation in a past or future draft does not block current formatting",async t=>{
	Object.defineProperty(globalThis,"window",{configurable:true,value:new EventTarget()});
	const id="oversized-history";
	t.after(()=>{setHistory(id);Reflect.deleteProperty(globalThis,"window");});
	const deep="[".repeat(2700)+"1"+"]".repeat(2700);
	recordPages(id,[pageChange(0,deep,"[2]")],1);
	recordPages(id,[pageChange(0,"[2]",deep)],1);
	const history=historyFor(id);
	await assert.rejects(reformatHistory(history,10,async()=>deep),RangeError);
	const next=await reformatHistory({...history,position:1},10,async()=>"[2]");
	for(const redo of [false,true]) {
		const restored=await preparePageRestore(id,next,redo,1,async()=>formatJsonWhitespace("[2]",10));
		assert.equal(restored.get(0),deep);
	}
});

test("reformat validates undo and redo independently across pages, incomplete drafts and duplicate keys",async t=>{
	Object.defineProperty(globalThis,"window",{configurable:true,value:new EventTarget()});
	const id="reformat-history";
	t.after(()=>{setHistory(id);Reflect.deleteProperty(globalThis,"window");});
	const original='[{"x":9007199254740993,"x":-0.00}]';
	const draft='[{"x":9007199254740993,"x":}]';
	const current='[{"x":9007199254740993,"x":1}]';
	const future='[{"x":9007199254740993,"x":2}]';
	recordPages(id,[pageChange(0,original,draft)],1);
	recordPages(id,[pageChange(0,draft,current),pageChange(2,'[1]','[2]')],1);
	recordPages(id,[pageChange(0,current,'[ '+current.slice(1))],1);
	recordPages(id,[pageChange(0,'[ '+current.slice(1),future)],1);
	const history={...historyFor(id),position:2};
	const read=async (part:number)=>part===0?current:part===2?'[2]':assert.fail("untouched page");
	await assert.rejects(reformatHistory(history,4,async i=>i===2?'[3]':current),/分块内容/);
	for(const space of [4,0]){
		const fmt=(text:string)=>formatJsonWhitespace(text,space);
		const next=await reformatHistory(history,space,read);
		assert.equal(next.position,2);
		assert.equal(next.steps.length,3);
		const currentRead=async (i:number)=>fmt(await read(i));
		const undo=await preparePageRestore(id,next,false,3,currentRead);
		assert.equal(undo.get(0),draft);
		assert.equal(undo.get(2),fmt('[1]'));
		const undoAgain=await preparePageRestore(id,{...next,position:1},false,3,async i=>undo.get(i)!);
		assert.equal(undoAgain.get(0),fmt(original));
		assert.equal((await preparePageRestore(id,next,true,3,currentRead)).get(0),fmt(future));
	}
});
