import {it} from "node:test";
import assert from "node:assert/strict";
import {createImageJobQueue} from "./imageToolsCompute.ts";

it("runs only the latest pending preview after an in-flight task", async () => {
	const queue=createImageJobQueue();
	const calls:string[]=[];
	let release!:()=>void;
	const active=queue.enqueue(async()=>{calls.push("active");await new Promise<void>(resolve=>{release=resolve;});},()=>true);
	await Promise.resolve();
	let obsolete=false;
	const stale=queue.enqueue(async()=>{calls.push("stale");},()=>!obsolete);
	const latest=queue.enqueue(async()=>{calls.push("latest");},()=>true);
	obsolete=true;
	release();
	await Promise.all([active,stale,latest]);
	assert.deepEqual(calls,["active","latest"]);
});
