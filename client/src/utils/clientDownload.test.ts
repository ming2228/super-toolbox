import {it} from "node:test";
import assert from "node:assert/strict";
import {clientDownload} from "./clientDownload.ts";
import {BatchOutput} from "./batchOutput.ts";
import type {DownloadJob} from "../../../shared/batchDownload.ts";

it("流式接收未知长度响应，隔离失败项并保留实际字节、文件名和类型",async t=>{
	const files: string[] = [];
	t.mock.method(globalThis,"fetch",async (url:string, options:RequestInit) => {
		assert.equal(options.credentials,"omit");
		if (url.endsWith("/count")) return new Response("",{headers:{"content-length":String(512*1024*1024+1)}});
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([0xf0,0x9f]));
				controller.enqueue(new Uint8Array([0x98,0x80]));
				controller.close();
			}
		});
		return new Response(body,{headers:{"content-type":"text/plain","content-disposition":"attachment; filename=sample.txt"}});
	});
	t.mock.method(BatchOutput.prototype,"add",async (name:string,blob:Blob)=>{
		files.push(name,blob.type,await blob.text());
		return name;
	});
	t.mock.method(BatchOutput.prototype,"finish",async () => "browser");
	let last:DownloadJob;
	await clientDownload("https://example.com/count\nhttps://example.com/file",1,new AbortController().signal,job=>{ last=job; });
	assert.deepEqual(files,["sample.txt","text/plain","😀"]);
	assert.equal(last!.succeeded,1);
	assert.equal(last!.failed,1);
	assert.match(last!.files[0].error!,/512 MiB/);
	assert.equal(last!.files[1].bytes,4);
});

it("only publishes active downloads until cancellation, retaining terminal details", async t => {
	const controller = new AbortController();
	t.mock.method(globalThis, "fetch", (_url:string, options:RequestInit) => new Promise((_resolve, reject) => {
		options.signal!.addEventListener("abort", () => reject(Error("cancelled")));
	}));
	const jobs:DownloadJob[] = [];
	const urls = Array.from({length:5000}, (_, i) => "https://example.org/" + i).join("\n");
	await clientDownload(urls, 3, controller.signal, job => {
		jobs.push(job);
		if (job.status === "running") controller.abort();
	});
	assert.equal(jobs[0].files.length, 3);
	assert.ok(jobs[0].files.every(file => file.status === "running"));
	assert.equal(jobs.at(-1)?.files.length, 5000);
	assert.ok(jobs.at(-1)?.files.every(file => file.status === "cancelled"));
});
