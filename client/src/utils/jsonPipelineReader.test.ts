import {test} from "node:test";
import assert from "node:assert/strict";
import {BlobWindowReader} from "./jsonPipelineReader.ts";

function stalled(times:number) {
	const source=new Blob(["abcdefghi"]);
	const slice=source.slice.bind(source);
	const starts:number[]=[];
	source.slice=(a,b)=>{
		const part=slice(a,b);
		starts.push(a!);
		if(times-->0) part.stream=()=>new ReadableStream<Uint8Array<ArrayBuffer>>({
			type:"bytes",
			start(controller){controller.enqueue(new Uint8Array([99]));},
			cancel(){return new Promise<void>(()=>{});}
		});
		return part;
	};
	return {source,starts};
}

for(const n of [1,2]) test("partial read stalls "+n+" time(s), no duplicate prefix",async()=>{
	const {source,starts}=stalled(n);
	const stats={};
	const reader=new BlobWindowReader(source,stats,undefined,"dense",20);
	try {
		assert.equal(new TextDecoder().decode(await reader.read(2,6)),"cdef");
		assert.equal(new TextDecoder().decode(await reader.read(7,9)),"hi");
		assert.deepEqual(stats,n===1?{readRetries:1}:{readRetries:2,readFallbacks:1});
		assert.deepEqual(starts,n===1?[2,2]:[2,2,2,7]);
	} finally {reader.close();}
});

test("fallback is bounded and rejects a short source",async()=>{
	const source=new Blob(["abc"]);
	source.slice=()=>new Blob(["a"]);
	const reader=new BlobWindowReader(source,{},undefined,"sparse",10);
	await assert.rejects(reader.read(0,3),/不完整/);
	source.slice=()=>Object.assign(new Blob(),{arrayBuffer:()=>new Promise<ArrayBuffer>(()=>{})});
	await assert.rejects(reader.read(0,3),/超时/);
});

for(const mode of ["dense","sparse"] as const) test("abort interrupts blocked "+mode+" reads without retrying",async()=>{
	const {source,starts}=stalled(1);
	if(mode==="sparse") source.slice=()=>{
		starts.push(0);
		return Object.assign(new Blob(),{arrayBuffer:()=>new Promise<ArrayBuffer>(()=>{})});
	};
	const stats={};
	const controller=new AbortController();
	const reader=new BlobWindowReader(source,stats,undefined,mode);
	const task=reader.read(0,4,controller.signal);
	controller.abort();
	await assert.rejects(task,{name:"AbortError"});
	assert.deepEqual(stats,{});
	assert.deepEqual(starts,[0]);
});
