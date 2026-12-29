import assert from "node:assert/strict";
import {test} from "node:test";
import {Worker as NodeWorker} from "node:worker_threads";

// Run the production worker entry points with a browser message bridge.
const workers: NodeWorker[] = [];
class TestWorker extends NodeWorker {
	onmessage?: (event:{data:unknown})=>void;
	onerror?: (error:Error)=>void;
	constructor(url:URL) {
		super(`
			const {parentPort, workerData} = require("node:worker_threads");
			global.self = {postMessage: data => parentPort.postMessage(data)};
			import(workerData).then(() => parentPort.on("message", data => self.onmessage({data})));
		`,{eval:true,workerData:url.href});
		workers.push(this);
		this.on("message", data => this.onmessage?.({data}));
		this.on("error", error => this.onerror?.(error));
	}
}

test("JSON computations stay on device and use a shared text worker when needed", async t => {
	const page = {
		superToolboxDesktop:true, location:new URL("http://127.0.0.1/"),
		localStorage:{getItem:()=> "00000000-0000-4000-8000-000000000001"}
	};
	Object.assign(globalThis,{window:page,Worker:TestWorker});
	t.after(async () => {
		await Promise.all(workers.map(worker => worker.terminate()));
		Reflect.deleteProperty(globalThis,"window");
		Reflect.deleteProperty(globalThis,"Worker");
	});
	const {default:http} = await import("../http/defaultInstance.ts");
	const {scan,formatLargeText,validateLargeText,searchLargeText} = await import("./jsonCompute.ts");
	const post = t.mock.method(http,"post",async () => ({success:false}));
	const blob = new Blob(["[123]"],{type:"application/json"});
	const controller = new AbortController();
	const {signal} = controller;

	// Remote desktop account behind a loopback proxy.
	const input = '{"id": 9007199254740993, "id":"\\u0041", "x": -0.0e+20}';
	assert.equal(await formatLargeText(input,0),'{"id":9007199254740993,"id":"\\u0041","x":-0.0e+20}');
	assert.deepEqual((await scan(blob,signal,()=>{})).ranges,[[1,4]]);
	page.superToolboxDesktop = false;
	page.location = new URL("https://example.org/");
	assert.deepEqual(await Promise.all(["中","?","🍊"].map(query=>searchLargeText("🍊中中",query))),[2,-1,0]);
	await validateLargeText(input);
	await assert.rejects(validateLargeText("[1,]"));
	await assert.rejects(formatLargeText("true false",2));
	await assert.rejects(formatLargeText("[".repeat(10000)+"0"+"]".repeat(10000),2),/缩进后内容过大/);
	assert.equal(workers.length,2);
	assert.equal(post.mock.callCount(),0);

	// Local Web, including an older server that does not support computation.
	page.location = new URL("http://localhost/");
	assert.equal(await formatLargeText("[1]",2),"[\n  1\n]");
	assert.equal(post.mock.callCount(),1);
	assert.equal(workers.length,2);
	post.mock.mockImplementation(async (path:string,body:unknown,config:any) => {
		assert.equal(config.fetchOptions.redirect,"error");
		if (path === "/jsonEditor/compute/text") {
			assert.deepEqual(body,{op:"search",text:"abc",query:"b"});
			return {success:true,result:{offset:1}};
		}
		assert.equal(path,"/jsonEditor/compute/index");
		assert.equal(body,blob);
		assert.equal(config.signal,signal);
		assert.equal(config.headers["Content-Type"],"application/octet-stream");
		return {success:true,result:{ranges:[[1,4]],array:true,object:false}};
	});
	assert.equal(await searchLargeText("abc","b"),1);
	assert.deepEqual((await scan(blob,signal,()=>{})).ranges,[[1,4]]);
	assert.equal(post.mock.callCount(),3);
	assert.equal(workers.length,2);
	post.mock.mockImplementation(async () => {
		controller.abort();
		return {success:false};
	});
	await assert.rejects(scan(blob,signal,()=>{}),{name:"AbortError"});
	assert.equal(workers.length,2);
});
