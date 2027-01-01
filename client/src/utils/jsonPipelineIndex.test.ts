import {test} from "node:test";
import assert from "node:assert/strict";
import {importPipelineResult,pipelineIndex,receivePipeline,releasePipelineFile,retainPipelineSource,temporaryWriter} from "./jsonPipelineIndex.ts";
import {readCachedPage,rememberSource} from "./jsonPageCache.ts";

const signal=new AbortController().signal;
const index={array:true,object:false,ranges:[[1,6]],metrics:[[1,1]]};
function stream(body:string,size=7){
	const header=new TextEncoder().encode(JSON.stringify({index,size}));
	const length=new Uint8Array(4);
	new DataView(length.buffer).setUint32(0,header.length,true);
	return new ReadableStream<Uint8Array>({start(controller){
		for(const bytes of [length,header,new TextEncoder().encode(body)]) {
			for(const byte of bytes) controller.enqueue(Uint8Array.of(byte));
		}
		controller.close();
	}});
}
test("split binary response preserves byte offsets through new document registration",async()=>{
	const result=await receivePipeline(stream('["茶"]'),signal,false);
	const document=importPipelineResult(result);
	assert.deepEqual(pipelineIndex.get(document),index);
	assert.equal(await document.slice(1,6).text(),'"茶"');
});
test("reject truncated, extended, malformed or cancelled streams before publication",async()=>{
	for(const input of [stream("[]"),stream("[123456789]"),stream("[]",2)]) {
		await assert.rejects(receivePipeline(input,signal,false));
	}
	await assert.rejects(receivePipeline(stream('["茶"]'),AbortSignal.abort(),false),{name:"AbortError"});
});

test("native byte stream reuses detached buffers across full and partial writes",async()=>{
	const size=(2<<20)+17;
	const header=new TextEncoder().encode(JSON.stringify({index,size}));
	const data=new Uint8Array(size+4+header.length);
	new DataView(data.buffer).setUint32(0,header.length,true);
	data.set(header,4);
	data.fill(65,4+header.length);
	data[data.length-1]=66;
	// Blob.stream provides a native bytes reader with arbitrary chunk boundaries.
	const blob=await receivePipeline(new Blob([data]).stream(),signal,false);
	assert.equal(blob.size,size);
	assert.equal(await blob.slice(-3).text(),"AAB");
	await assert.rejects(receivePipeline(new Blob([data,"x"]).stream(),signal,false),/长度不匹配/);
	await assert.rejects(receivePipeline(new Blob([data.subarray(0,-1)]).stream(),signal,false),/不完整/);
});

test("sparse fallback uses byte offsets, rejects holes and discards stale indexes",async()=>{
	const packet=(body='["茶",null,null]',pages=index)=>{
		const info={size:17,index:pages,patches:[[7,"input"],[12,"input"]]};
		const header=new TextEncoder().encode(JSON.stringify(info));
		const length=new Uint8Array(4);
		new DataView(length.buffer).setUint32(0,header.length,true);
		return new Blob([length,header,body]).stream();
	};
	const values=async()=>['"米"', '999999999999999999999'];
	const blob=await receivePipeline(packet(),signal,false,values);
	assert.equal(await blob.text(),'["茶","米",999999999999999999999]');
	assert.equal(pipelineIndex.has(blob),false);
	const pages={...index,ranges:[[1,11],[12,16]],metrics:[[2,2],[1,1]]};
	const patched=await receivePipeline(packet(undefined,pages),signal,false,async()=>['"米"','[1,2]']);
	assert.deepEqual(pipelineIndex.get(patched),{...index,ranges:[[1,12],[13,18]],metrics:[[2,2],[1,4]]});
	await assert.rejects(receivePipeline(packet(),signal,false),/补算结果不完整/);
	await assert.rejects(receivePipeline(packet('["茶",true,null]'),signal,false,values),/占位/);
});

function inlinePacket(count:number, corrupt=false) {
	const rows=Array.from({length:count},(_,i)=>`[${count-i},null,"茶"]`);
	const text="["+rows.join(",")+"]";
	const body=new TextEncoder().encode(text);
	const table=new Uint8Array(count*8);
	const view=new DataView(table.buffer);
	let at=1;
	for(const [i,row] of rows.entries()){
		const len=new TextEncoder().encode(row).length;
		view.setUint32(i*8,corrupt?1:at,true);
		view.setUint32(i*8+4,len,true);
		at+=len+1;
	}
	const info={inline:count,projected:true,size:body.length,index:{...index,ranges:[[1,body.length-1]],metrics:[[count,count]]}};
	const header=new TextEncoder().encode(JSON.stringify(info));
	const length=new Uint8Array(4);
	new DataView(length.buffer).setUint32(0,header.length,true);
	return new Blob([length,header,table,body]).stream();
}

test("inline replay preserves sorted UTF-8 rows across bounded batches and updates page metrics",async()=>{
	const batches:number[]=[];
	const result=await receivePipeline(inlinePacket(2051),signal,false,async({patches=[]})=>{
		batches.push(patches.length);
		return patches.map(([,value])=>JSON.stringify(["茶",JSON.parse(value)[0]]));
	});
	assert.deepEqual(batches,[1024,1024,3]);
	assert.deepEqual(JSON.parse(await result.text()),Array.from({length:2051},(_,i)=>["茶",2051-i]));
	assert.deepEqual(pipelineIndex.get(result),{...index,ranges:[[1,result.size-1]],metrics:[[2051,2051*4]]});
	await assert.rejects(receivePipeline(inlinePacket(10,true),signal,false,async()=>[]),/位置无效/);
	await assert.rejects(receivePipeline(inlinePacket(10),signal,false,async()=>[]),/结果不完整/);
});

test("inline object replay obeys byte limits across windows and keeps unchanged members exact",async()=>{
	const encoder=new TextEncoder();
	const chunks:string[]=[];
	const ranges:number[][]=[];
	const table=new Uint8Array(4*8);
	const view=new DataView(table.buffer);
	const expected:string[]=[];
	let pos=1;
	for(let i=0;i<4;i++) {
		const key='"茶'+i+'" : ';
		const row='['+i+',"茶'+i+'","'+"x".repeat(680000)+'"]';
		const suffix=',"b'+i+'":9007199254740993';
		const chunk=key+row+suffix;
		chunks.push(chunk);
		expected.push(key+'[0,"🍊"]'+suffix);
		view.setUint32(i*8,pos+encoder.encode(key).length,true);
		view.setUint32(i*8+4,encoder.encode(row).length,true);
		const end=pos+encoder.encode(chunk).length;
		ranges.push([pos,end]);
		pos=end+1;
	}
	const body="{"+chunks.join(",")+"}";
	const header=encoder.encode(JSON.stringify({inline:4,projected:true,size:pos,
		index:{array:false,object:true,ranges,metrics:chunks.map(()=>[2,2])}}));
	const prefix=new Uint8Array(4);
	new DataView(prefix.buffer).setUint32(0,header.length,true);
	const packet=()=>new Blob([prefix,header,table,body]).stream();
	let calls=0;
	const result=await receivePipeline(packet(),signal,false,async({patches=[]})=>{
		assert.equal(patches.length,1);
		assert.equal(JSON.parse(patches[0][1])[1],"茶"+calls++);
		return ['[0,"🍊"]'];
	});
	assert.equal(calls,4);
	assert.equal(await result.text(),"{"+expected.join(",")+"}");
	const pages=pipelineIndex.get(result)!;
	for(const [i,[start,end]] of pages.ranges.entries()) {
		assert.equal(await result.slice(start,end).text(),expected[i]);
		assert.deepEqual(pages.metrics?.[i],[2,5]);
	}
	const controller=new AbortController();
	await assert.rejects(receivePipeline(packet(),controller.signal,false,async()=>{
		controller.abort();
		return ["null"];
	}),{name:"AbortError"});
});

test("temporary pipeline files honor quota, retain undo and redo blobs and release failed opens",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	const old=Object.getOwnPropertyDescriptor(globalThis,"navigator");
	const names=new Set<string>();
	let quota=12<<20,denied=false,busy=false;
	const dir={
		async getFileHandle(name:string) {
			names.add(name);
			return {async createWritable(){
				if(denied) throw new DOMException("full","QuotaExceededError");
				return {async close(){}};
			}};
		},
		async removeEntry(name:string){
			if(busy) {busy=false;throw new DOMException("busy","NoModificationAllowedError");}
			names.delete(name);
		}
	};
	Object.defineProperty(globalThis,"navigator",{configurable:true,value:{
		storage:{async estimate(){return {usage:1<<20,quota};},async getDirectory(){return {async getDirectoryHandle(){return dir;}};}},
		locks:{async request(_name:string,use:()=>Promise<void>){await use();}}
	}});
	try {
		assert.equal(await temporaryWriter(11<<20),undefined);
		quota=128<<20;
		assert.equal(await temporaryWriter(10<<20),undefined);
		assert.equal(names.size,0);
		denied=true;
		assert.equal(await temporaryWriter(11<<20),undefined);
		assert.equal(names.size,0);
		denied=false;
		const history=[];
		for(const text of ["original","result"]) {
			const output=await temporaryWriter(11<<20);
			assert.ok(output);
			await output.writer.close();
			const blob=new Blob([text]);
			output.retain(blob);
			history.push(blob);
		}
		assert.equal(names.size,2);
		const derived=history[0].slice();
		retainPipelineSource(derived,history[0]);
		releasePipelineFile(history[0]);
		releasePipelineFile(history[0]);
		assert.equal(names.size,2,"a derived result must keep its source alive after local removal");
		releasePipelineFile(derived);
		assert.equal(names.size,1);
		busy=true;
		releasePipelineFile(history[1]);
		assert.equal(names.size,1);
		await Promise.resolve();
		t.mock.timers.tick(50);
		await Promise.resolve();
		assert.equal(names.size,0);
		const upload=await temporaryWriter(11<<20);
		assert.ok(upload);
		await upload.writer.close();
		const imported=new Blob(["[0,1]"]);
		upload.retain(imported);
		const meta={parts:2,bytes:5,revision:1,array:true,object:false};
		rememberSource(meta,imported,[[1,2],[3,4]]);
		releasePipelineFile(imported);
		assert.equal(names.size,1,"the cloud document still needs the original OPFS ranges");
		assert.equal(await readCachedPage(meta,1,async()=>assert.fail("unexpected remote read")),"1");
	} finally {
		if(old) Object.defineProperty(globalThis,"navigator",old);
		else Reflect.deleteProperty(globalThis,"navigator");
	}
});

test("pipeline worker result registers complete editor pages only on its returned Blob",async()=>{
	const {runPipeline}=await import("./jsonPipeline.ts");
	const old=Object.getOwnPropertyDescriptor(globalThis,"Worker");
	const body=new Blob(['["茶",2]']);
	const complete={array:true,object:false,ranges:[[1,6],[7,8]],metrics:[[1,1],[1,1]]};
	let pages:unknown=complete;
	class MockWorker {
		onmessage!:(event:{data:unknown})=>void;
		postMessage(){
			this.onmessage({data:structuredClone({result:body,pages,inMemory:true,stats:{selected:2}})});
		}
		terminate(){}
	}
	Object.defineProperty(globalThis,"Worker",{configurable:true,value:MockWorker});
	try {
		const run=()=>runPipeline(body,{lang:"javascript",filter:"",sort:"return index",desc:false,transform:""},signal);
		const result=await run();
		assert.deepEqual(pipelineIndex.get(result),complete);
		assert.equal(pipelineIndex.has(body),false);
		for(pages of [undefined,{...complete,array:false},{...complete,ranges:[[1,6],[6,8]]},
			{...complete,ranges:[[1,6],[7,9]]},{...complete,metrics:[[1,1]]},
			{...complete,metrics:[[2,2],[1,1]]},{...complete,metrics:[[1,0],[1,1]]}]) {
			const fallback=await run();
			assert.equal(pipelineIndex.has(fallback),false);
			assert.equal(await fallback.text(),await body.text());
		}
	} finally {
		if(old) Object.defineProperty(globalThis,"Worker",old);
		else Reflect.deleteProperty(globalThis,"Worker");
	}
});

test("pipeline progress renews only the idle deadline and never replays scripts",async t=>{
	const {runPipeline}=await import("./jsonPipeline.ts");
	t.mock.timers.enable({apis:["setTimeout"]});
	const old=Object.getOwnPropertyDescriptor(globalThis,"Worker");
	const body=new Blob(["[]"]);
	let emit!:(data:unknown)=>void,requests=0,terminated=0;
	class MockWorker {
		onmessage!:(event:{data:unknown})=>void;
		postMessage(){requests++;emit=data=>this.onmessage({data});}
		terminate(){terminated++;}
	}
	Object.defineProperty(globalThis,"Worker",{configurable:true,value:MockWorker});
	try {
		const run=()=>runPipeline(body,{lang:"javascript",filter:"",sort:"return index",desc:false,transform:""},signal);
		const slow=run();
		t.mock.timers.tick(30000);
		emit({progress:"读取原文"});
		t.mock.timers.tick(30000);
		emit({result:body,stats:{}});
		assert.equal(await slow,body);
		const stalled=run();
		emit({progress:"关闭结果文件"});
		t.mock.timers.tick(45000);
		await assert.rejects(stalled,/关闭结果文件.*45 秒/);
		const script=run();
		emit({script:true});
		t.mock.timers.tick(10000);
		emit({progress:"执行脚本"});
		t.mock.timers.tick(5000);
		await assert.rejects(script,/脚本运行超时/);
		assert.equal(terminated,3);
		assert.equal(requests,3);
	} finally {
		if(old) Object.defineProperty(globalThis,"Worker",old);
		else Reflect.deleteProperty(globalThis,"Worker");
	}
});

test("a temporary file opened after the idle deadline is released without dispatch",async t=>{
	const {runPipeline}=await import("./jsonPipeline.ts");
	t.mock.timers.enable({apis:["setTimeout"]});
	const old=Object.getOwnPropertyDescriptor(globalThis,"Worker");
	const navigatorBefore=Object.getOwnPropertyDescriptor(globalThis,"navigator");
	let opened!:()=>void,removed!:()=>void,requests=0;
	const file=new Promise(resolve=>{opened=()=>resolve({createWritable(){}});});
	const released=new Promise<void>(resolve=>{removed=resolve;});
	const dir={async getFileHandle(){return file;},async removeEntry(){removed();}};
	class MockWorker {
		postMessage(){requests++;}
		terminate(){}
	}
	Object.defineProperty(globalThis,"Worker",{configurable:true,value:MockWorker});
	Object.defineProperty(globalThis,"navigator",{configurable:true,value:{
		storage:{async getDirectory(){return {async getDirectoryHandle(){return dir;}};}},
		locks:{async request(_name:string,use:()=>Promise<void>){await use();}}
	}});
	try {
		const pending=runPipeline({size:11<<20} as Blob,{lang:"javascript",filter:"",sort:"return index",desc:false,transform:""},signal,undefined,true);
		t.mock.timers.tick(45000);
		await assert.rejects(pending,/准备临时文件/);
		opened();
		await released;
		assert.equal(requests,0);
	} finally {
		if(old) Object.defineProperty(globalThis,"Worker",old);
		else Reflect.deleteProperty(globalThis,"Worker");
		if(navigatorBefore) Object.defineProperty(globalThis,"navigator",navigatorBefore);
		else Reflect.deleteProperty(globalThis,"navigator");
	}
});

for(const bytes of [false,true]) test("cancellation interrupts a pending "+(bytes?"BYOB":"default")+" response",async()=>{
	const controller=new AbortController();
	let cancelled=0;
	const input=new ReadableStream<Uint8Array>({
		...(bytes?{type:"bytes" as const}:{}),
		cancel(){cancelled++;return new Promise<void>(()=>{});}
	});
	const task=receivePipeline(input,controller.signal,false);
	controller.abort();
	await assert.rejects(task,{name:"AbortError"});
	assert.equal(input.locked,false);
	assert.equal(cancelled,1);
});

test("a missing EOF times out without publishing or rerunning the transform",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	const header=new TextEncoder().encode(JSON.stringify({index,size:7}));
	const prefix=new Uint8Array(4);
	new DataView(prefix.buffer).setUint32(0,header.length,true);
	let calls=0,cancelled=0;
	const input=new ReadableStream<Uint8Array>({
		start(controller){
			controller.enqueue(prefix);
			controller.enqueue(header);
			controller.enqueue(new TextEncoder().encode('["茶"]'));
		},
		cancel(){cancelled++;return new Promise<void>(()=>{});}
	});
	const task=receivePipeline(input,signal,false,async()=>{calls++;return [];});
	await new Promise(resolve=>setImmediate(resolve));
	t.mock.timers.tick(45000);
	await assert.rejects(task,/接收 JSON 结果.*45 秒/);
	assert.equal(input.locked,false);
	assert.equal(cancelled,1);
	assert.equal(calls,1);
});

test("cancellation during temporary file creation discards even a late writer",async t=>{
	const before=Object.getOwnPropertyDescriptor(globalThis,"navigator");
	t.after(()=>{
		if(before) Object.defineProperty(globalThis,"navigator",before);
		else Reflect.deleteProperty(globalThis,"navigator");
	});
	let start!:()=>void,finish!:()=>void,removed!:()=>void,aborted=0,unlocked=false;
	const opening=new Promise<void>(resolve=>{start=resolve;});
	const ready=new Promise<void>(resolve=>{finish=resolve;});
	const released=new Promise<void>(resolve=>{removed=resolve;});
	const dir={
		async getFileHandle(){return {async createWritable(){
			start();
			await ready;
			return {abort(){aborted++;return new Promise<void>(()=>{});}};
		}};},
		async removeEntry(){removed();}
	};
	Object.defineProperty(globalThis,"navigator",{configurable:true,value:{
		storage:{async getDirectory(){return {async getDirectoryHandle(){return dir;}};}},
		locks:{async request(_name:string,use:()=>Promise<void>){await use();unlocked=true;}}
	}});
	const controller=new AbortController();
	const input=stream("",11<<20);
	const task=receivePipeline(input,controller.signal,true);
	await opening;
	controller.abort();
	await assert.rejects(task,{name:"AbortError"});
	assert.equal(input.locked,false);
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(unlocked,true,"release lock even if createWritable never settles");
	await released;
	finish();
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(aborted,1);
});
