import assert from "node:assert/strict";
import {test} from "node:test";
import {verifySnapshot} from "./jsonSnapshot.ts";

test("snapshot validation reads complete byte stream including UTF-8 content",async()=>{
	const blob=new Blob(['["雪","',"x".repeat(2*1024*1024),'"]']);
	await verifySnapshot(blob,new AbortController().signal);
});

test("a failed, empty or short snapshot blocks replacement",async()=>{
	const signal=new AbortController().signal;
	const short=new Blob(["[123]"]);
	short.stream=()=>new Blob(["["]).stream();
	const failed=new Blob(["[123]"]);
	failed.stream=()=>new ReadableStream({start(controller){controller.error(Error("disk full"));}});
	for(const blob of [new Blob(),short,failed]) {
		await assert.rejects(verifySnapshot(blob,signal),/已取消覆盖/);
	}
});

test("cancelling a snapshot keeps the abort reason",async()=>{
	const controller=new AbortController();
	controller.abort();
	await assert.rejects(verifySnapshot(new Blob(["[]"]),controller.signal),{name:"AbortError"});
});

test("cancelling a blocked snapshot releases the stream even if cancel stalls",async()=>{
	const controller=new AbortController();
	const blob=new Blob(["[]"]);
	let cancelled=0;
	const input=new ReadableStream<Uint8Array<ArrayBuffer>>({
		cancel(){cancelled++;return new Promise<void>(()=>{});}
	});
	blob.stream=()=>input;
	const task=verifySnapshot(blob,controller.signal);
	controller.abort(Error("stop"));
	await assert.rejects(task,controller.signal.reason);
	assert.equal(cancelled,1);
	assert.equal(input.locked,false);
});

test("a stalled snapshot resumes at the first unverified byte",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	const blob=new Blob(["[123]"]);
	const input=new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller){controller.enqueue(Uint8Array.of(91,49));},
		cancel(){return new Promise<void>(()=>{});}
	});
	blob.stream=()=>input;
	const slice=blob.slice.bind(blob);
	const starts:number[]=[];
	blob.slice=(start,end)=>{starts.push(start!);return slice(start,end);};
	const task=verifySnapshot(blob,new AbortController().signal);
	await new Promise(resolve=>setImmediate(resolve));
	t.mock.timers.tick(2000);
	await task;
	assert.deepEqual(starts,[2]);
	assert.equal(input.locked,false);
});
