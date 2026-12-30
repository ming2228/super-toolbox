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
