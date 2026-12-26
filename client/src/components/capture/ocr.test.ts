import {test} from "node:test";
import assert from "node:assert/strict";
import {appendOcrSlice, mergeLineBreaks, ocrSlices, recognizeCapture, type OcrLine} from "./ocr.ts";

test("文字识别按原始像素分段，限制单段大小且接缝两侧有重叠", () => {
	assert.deepEqual(ocrSlices(720,1600),[{y:0,height:1600}]);
	assert.deepEqual(ocrSlices(2000,4000),[{y:0,height:4000}]);
	for (const [width,height] of [[2000,4001],[1440,32760],[3840,12000],[32760,1400]]) {
		const parts = ocrSlices(width,height);
		assert.equal(parts[0].y,0);
		let end = 0;
		for (const part of parts) {
			assert.ok(part.height*width <= 8_000_000);
			if (end) assert.ok(end-part.y >= 60);
			assert.ok(part.y+part.height > end);
			end = part.y+part.height;
		}
		assert.equal(end,height);
	}
});

test("跨段只合并重叠文字，保留相邻同文、并列列和单侧漏识别的行", () => {
	const row = (text:string,y:number,x=10):OcrLine => ({text,x,y,width:100,height:18,confidence:0.9});
	const output = [row("相同",870),row("相同",910),{...row("截",990),height:10}];
	appendOcrSlice(output,[
		row("相同",11),row("第二列",10,130),row("补行",50),row("截断处",90),row("末行",120)
	],900,1000);
	assert.deepEqual(output.map(r => [r.text,r.y]),[
		["相同",870],["相同",910],["第二列",910],["补行",950],["截断处",990],["末行",1020]
	]);
	assert.equal(output[4].height,18);
});

test("文字识别编码期间取消后不再发送请求", async t => {
	const controller = new AbortController();
	const fetch = t.mock.method(globalThis,"fetch",async () => Response.json({lines:[]}));
	const canvas = {width:10,height:10,toBlob(callback:BlobCallback) {
		controller.abort();
		callback(new Blob());
	}} as HTMLCanvasElement;
	await assert.rejects(recognizeCapture(canvas,controller.signal,() => {}),{name:"AbortError"});
	assert.equal(fetch.mock.callCount(),0);
});

test("长图依次裁剪、编码、识别，复用截图凭证且从不编码整幅画布", async t => {
	const source = {width:2000,height:5000} as HTMLCanvasElement;
	const events:string[] = [];
	const controller = new AbortController();
	const stub = (key:"window"|"document",value:unknown) => {
		const previous = Object.getOwnPropertyDescriptor(globalThis,key);
		Object.assign(globalThis,{[key]:value});
		t.after(() => {
			if (previous) Object.defineProperty(globalThis,key,previous);
			else Reflect.deleteProperty(globalThis,key);
		});
	};
	stub("window",{toolboxCapture:{ticket:"ocr-test"}});
	stub("document",{createElement:() => ({
		getContext:() => ({drawImage(canvas:HTMLCanvasElement,x:number,y:number,w:number,h:number) {
			assert.equal(canvas,source);
			assert.deepEqual([x,w],[0,source.width]);
			events.push(`crop:${y}:${h}`);
		}}),
		toBlob(callback:BlobCallback,type:string) {
			events.push(type);
			callback(new Blob(["slice"],{type}));
		}
	})});
	t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit) => {
		assert.equal(url,"/__capture/ocr");
		assert.equal(init.signal,controller.signal);
		assert.equal(new Headers(init.headers).get("x-capture-session"),"ocr-test");
		assert.ok(init.body instanceof Blob);
		events.push("send");
		await Promise.resolve();
		events.push("complete");
		return Response.json({lines:[]});
	});
	assert.deepEqual(await recognizeCapture(source,controller.signal,() => {}),[]);
	assert.deepEqual(events,[
		"crop:0:2596","image/png","send","complete",
		"crop:2404:2596","image/png","send","complete"
	]);
});

test("合并换行保留英文单词间隔和行内空格，去除空行", () => {
	assert.equal(mergeLineBreaks("  截图\n  文字  \r\n\nHello\n World  2\n次 "),"截图文字Hello World  2次");
	assert.equal(mergeLineBreaks("\n  \n"),"");
});
