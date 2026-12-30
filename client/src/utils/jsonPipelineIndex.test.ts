import {test} from "node:test";
import assert from "node:assert/strict";
import {importPipelineResult,pipelineIndex,receivePipeline} from "./jsonPipelineIndex.ts";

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
