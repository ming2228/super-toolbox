import {test} from "node:test";
import assert from "node:assert/strict";
import {bounds, box, contains, drawCapture, fitText, hasEdits, initialStyle, mosaicRegion, moveCrop, resizeCrop, resizeText, translate} from "./annotations.ts";
import {afterFirstPaint, readFrame} from "./api.ts";
import {normalizeWatermark} from "../watermark/watermark.ts";
import {matchScroll} from "./stitch.ts";
import {backgroundStrips,coveredRange,readScrollStep,wheelPixels} from "./useScrollCapture.ts";

test("文字从四个角等比缩放，固定对角并限制字号和图片边界", () => {
	const ctx = {
		canvas:{width:400,height:300}, font:"",
		measureText(line:string) {return {width:line.length*parseFloat(this.font)};}
	} as unknown as CanvasRenderingContext2D;
	const mark = {...initialStyle({size:20}),kind:"text" as const,points:[{x:160,y:120}],text:"标注\n1234"};
	for (const corner of ["nw","ne","sw","se"] as const) {
		const dx = corner.endsWith("w") ? -80 : 80, dy = corner.startsWith("n") ? -50 : 50;
		const larger = resizeText(mark,corner,dx,dy,ctx);
		assert.deepEqual(bounds(larger,ctx),{x:dx<0 ? 80 : 160,y:dy<0 ? 70 : 120,width:160,height:100});
		assert.deepEqual(resizeText(larger,corner,-dx,-dy,ctx),mark);
		assert.equal(resizeText(mark,corner,-dx*4,-dy*4,ctx).size,10);
		const r = bounds(resizeText(mark,corner,dx*10,dy*10,ctx),ctx);
		assert.ok(r.x >= 0 && r.y >= 0 && r.x+r.width <= 400 && r.y+r.height <= 300);
	}
	assert.deepEqual(fitText(translate(mark,400,300),ctx).points,[{x:320,y:250}]);
	assert.deepEqual(fitText(translate(mark,-400,-300),ctx).points,[{x:0,y:0}]);
	assert.deepEqual(mark.points,[{x:160,y:120}]);
});

test("原尺寸桌面刷新只覆盖选区外的像素，包括贴边和全屏选区",()=>{
	for(const [x,y,width,height] of [[2,1,5,3],[0,0,8,6],[7,5,1,1],[0,0,7,5],[2,0,4,6]]){
		const hits=new Uint8Array(48);
		for(const r of backgroundStrips(8,6,{x,y,width,height})){
			assert.ok(r.width>0 && r.height>0);
			for(let j=r.y;j<r.y+r.height;j++)for(let i=r.x;i<r.x+r.width;i++)hits[j*8+i]++;
		}
		for(let j=0;j<6;j++)for(let i=0;i<8;i++)
			assert.equal(hits[j*8+i],i>=x && i<x+width && j>=y && j<y+height ? 0 : 1);
	}
});

test("连续滚动保留触控板小位移并限制大幅滚动积压",()=>{
	assert.equal(wheelPixels(-0.5,0,600),-1);
	assert.equal(wheelPixels(-3,1,600),-120);
	assert.equal(wheelPixels(0.5,0,600),1);
	assert.equal(wheelPixels(12,0,600),12);
	assert.equal(wheelPixels(3,1,600),120);
	assert.equal(wheelPixels(1,2,400),260);
	assert.equal(wheelPixels(999,0,600),360);
});

test("兼容模式上下滚动只追加已覆盖范围外的内容",()=>{
	assert.deepEqual(coveredRange(0,320,320,-100),{cursor:0,prepend:100,append:0});
	assert.deepEqual(coveredRange(0,420,320,90),{cursor:90,prepend:0,append:0});
	assert.deepEqual(coveredRange(90,420,320,60),{cursor:150,prepend:0,append:50});
	assert.deepEqual(coveredRange(150,470,320,-180),{cursor:0,prepend:30,append:0});
});

test("滚动取帧读取超时能重试，权限弹窗返回时不重复报错", async t => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.assign(globalThis, {window: {toolboxCapture: {ticket:"test"}}});
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, "window", previous);
		else Reflect.deleteProperty(globalThis, "window");
	});
	const controller = new AbortController();
	t.mock.method(AbortSignal,"timeout",() => controller.signal, {times:1});
	t.mock.method(globalThis,"fetch",async (_url:string, init:RequestInit) => {
		assert.equal(init.signal,controller.signal);
		return {ok:true, status:200, arrayBuffer() {
			controller.abort();
			throw controller.signal.reason;
		}};
	}, {times:1});
	await assert.rejects(readFrame("frame",{}),/滚动截图超时/);
	t.mock.method(globalThis,"fetch",async (_url:string, init:RequestInit) => {
		assert.equal(init.signal?.aborted,false);
		return new Response(null,{status:204});
	});
	assert.equal(await readFrame("frame",{}),null);
});

test("覆盖层首帧后只显示一次，隐藏窗口停帧时回退，卸载取消通知",()=>{
	let ready=0;
	let frame:FrameRequestCallback|undefined;
	let fallback:(()=>void)|undefined;
	const schedule=()=>afterFirstPaint(()=>ready++,{
		requestAnimationFrame(callback) {frame=callback;return 1;},
		cancelAnimationFrame() {frame=undefined;},
		setTimeout(callback) {fallback=callback as ()=>void;return 2;},
		clearTimeout() {fallback=undefined;}
	});
	schedule();
	frame!(0);
	assert.equal(ready,0);
	frame!(16);
	assert.equal(ready,1);
	assert.equal(fallback,undefined);
	schedule();
	fallback!();
	assert.equal(ready,2);
	assert.equal(frame,undefined);
	const cancel=schedule();
	cancel();
	assert.equal(frame,undefined);
	assert.equal(fallback,undefined);
});

test("重复编辑钉图从原图重绘，保留已有标注且水印只绘制一层",()=>{
	const source={width:400,height:200} as HTMLCanvasElement;
	const layers:string[]=[];
	const ctx={
		canvas:{width:400,height:200},
		clearRect(){layers.length=0;},
		drawImage(image:HTMLCanvasElement){assert.equal(image,source);layers.push("原图");},
		strokeRect(){layers.push("方框");},
		fillText(text:string){layers.push(text);},
		save(){},restore(){},resetTransform(){},translate(){},rotate(){},scale(){},
		measureText(){return {width:40,actualBoundingBoxLeft:20,actualBoundingBoxRight:20,
			actualBoundingBoxAscent:10,actualBoundingBoxDescent:10};}
	} as unknown as CanvasRenderingContext2D;
	const mark={...initialStyle({}),kind:"box" as const,points:[{x:10,y:20},{x:30,y:40}]};
	const document={source,marks:[mark],watermark:normalizeWatermark({mode:"visible",visible:{layout:"single",text:"水印"}})};
	drawCapture(ctx,document);
	drawCapture(ctx,{...document,marks:[mark,translate(mark,5,5)]});
	assert.deepEqual(layers,["原图","方框","方框","水印"]);
	drawCapture(ctx,document);
	assert.deepEqual(layers,["原图","方框","水印"]);
});

function page(offset:number, header=0, footer=0, sparse=false) {
	const width=156, height=241;
	const data=new Uint8ClampedArray(width*height*4);
	for(let y=0;y<height;y++) {
		const row = y<header || y>=height-footer ? y : y+offset;
		for(let x=0;x<width;x++) {
			const i=(y*width+x)*4;
			if (x<22 || x>112 || sparse && row%18>=10) continue;
			data[i]=(row*101+x*31)%256;
			data[i+1]=(row*37+x)%256;
			data[i+2]=(row*row*7+x)%251;
			data[i+3]=255;
		}
	}
	return {width,height,data};
}

const region = {x:12,y:23,width:156,height:241};
function scrollFrames(...offsets:(number | null)[]) {
	const calls:boolean[] = [];
	async function frame(x:number,y:number,scroll:boolean) {
		assert.deepEqual([x,y],[90,143]);
		calls.push(scroll);
		const offset = offsets.shift();
		assert.notEqual(offset,undefined);
		if (offset == null) return null;
		return {getContext:()=>({getImageData(...args:number[]) {
			assert.deepEqual(args,[12,23,156,241]);
			return page(offset);
		}})} as unknown as HTMLCanvasElement;
	}
	return {calls,frame};
}

test("手动滚动定位到选区内指针所在的滚动面板，越界时回到选区中心",async()=>{
	for(const [pointer,expected] of [
		[{x:14,y:25},[14,25]],
		[{x:168,y:26},[90,143]],
		[{x:70,y:264},[90,143]]
	] as const) {
		const calls:number[][] = [];
		const result = await readScrollStep({frame:async(x,y)=>{
			calls.push([x,y]);
			return null;
		}},region,page(0) as ImageData,false,()=>false,pointer);
		assert.equal(result,null);
		assert.deepEqual(calls,[expected]);
	}
});

test("即时滚动和延迟两帧的滚动都仅发送一次滚轮，按原选区和前帧拼接",async()=>{
	for (const delayed of [false,true]) {
		const api = delayed ? scrollFrames(30,30,75) : scrollFrames(75);
		const result = await readScrollStep(api,region,page(30) as ImageData,true,()=>false);
		assert.ok(result?.match);
		assert.equal(result.match.shift,45);
		assert.deepEqual(result.pixels,page(75));
		assert.deepEqual(api.calls,delayed ? [true,false,false] : [true]);
	}
});

test("连续三帧未变化时，首次未滚动和已拼接到末尾分别提示",async()=>{
	for (const progressed of [false,true]) {
		const api = scrollFrames(0,0,0);
		const result = await readScrollStep(api,region,page(0) as ImageData,progressed,()=>false);
		assert.deepEqual(result,{message:progressed ? "画面未变化，可能已到底部" : "未检测到滚动，请确认选区内存在可滚动内容"});
		assert.deepEqual(api.calls,[true,false,false]);
	}
});

test("复抓无重叠或原生暂停时停止，不追加错误画面或提示到底",async()=>{
	for (const offset of [245,null]) {
		const api = scrollFrames(0,offset);
		const result = await readScrollStep(api,region,page(0) as ImageData,true,()=>false);
		assert.deepEqual(result,offset == null ? null : {message:"未找到可靠重叠区域，已保留上次拼接结果"});
		assert.deepEqual(api.calls,[true,false]);
	}
});

test("等待复抓时关闭截图不会再请求下一帧",async()=>{
	const api = scrollFrames(0);
	let cancelled = false;
	const step = readScrollStep(api,region,page(0) as ImageData,false,()=>cancelled);
	await new Promise(resolve=>setTimeout(resolve,0));
	cancelled = true;
	assert.equal(await step,null);
	assert.deepEqual(api.calls,[true]);
});

test("固定导航、页脚、侧边栏只保留一次，切缝在滚动内容内",()=>{
	for(const offset of [1,21,84,135]) {
		const first=page(0,30,25,true), next=page(offset,30,25,true);
		const match=matchScroll(first,next);
		assert.ok(typeof match==="object");
		assert.equal(match.shift,offset);
		assert.ok(match.seam>=30 && match.seam+offset<216);
		const stride=first.width*4;
		const cut=(match.seam+match.shift)*stride;
		const joined=new Uint8ClampedArray(first.data.length+stride*offset);
		joined.set(first.data.slice(0,cut));
		joined.set(next.data.slice(match.seam*stride),cut);
		assert.deepEqual(joined.slice(0,30*stride),first.data.slice(0,30*stride));
		assert.deepEqual(joined.slice(-25*stride),first.data.slice(-25*stride));
		assert.deepEqual(joined.slice(30*stride,216*stride),first.data.slice(30*stride,216*stride));
	}
});

test("渐变内容优先精确匹配，避免选到相近的错误位移",()=>{
	const gradient=(offset:number)=>{
		const width=12,height=180,data=new Uint8ClampedArray(width*height*4);
		for(let y=0;y<height;y++) data.fill(y+offset,y*width*4,(y+1)*width*4);
		return {width,height,data};
	};
	const match=matchScroll(gradient(0),gradient(40));
	assert.ok(typeof match==="object");
	assert.equal(match.shift,40);
});

test("重复帧、无重叠、尺寸变化和微小局部变动不追加",()=>{
	const a=page(0);
	assert.equal(matchScroll(a,page(0)),"same");
	assert.equal(matchScroll(a,page(245)),"missing");
	assert.equal(matchScroll(a,{...a,width:1}),"missing");
	const cursor=page(0);
	cursor.data[300]^=128;
	assert.equal(matchScroll(a,cursor),"missing");
});

test("反向框选、边界移动与缩放始终限定在原图内",()=>{
	const r=box({x:66,y:99},{x:5,y:4});
	assert.deepEqual(r,{x:5,y:4,width:61,height:95});
	assert.equal(contains(r,{x:66,y:5}),false);
	assert.deepEqual(moveCrop(r,-10,55,{width:100,height:100}),{...r,x:0,y:5});
	assert.deepEqual(resizeCrop(r,{x:88,y:155},"nw"),{x:65,y:98,width:1,height:1});
	assert.deepEqual(resizeCrop(r,{x:6,y:90},"se"),{...r,width:1,height:86});
});

test("已有标注或仅剩撤销、重做历史时保持选区锁定",()=>{
	const marks=[{...initialStyle({}),kind:"mosaic" as const,points:[{x:10,y:20}]}];
	assert.equal(hasEdits([],[],[]),false);
	assert.equal(hasEdits(marks,[],[]),true);
	assert.equal(hasEdits([],[marks],[]),true);
	assert.equal(hasEdits([],[],[marks]),true);
});

test("整幅长图马赛克临时画布限制在源图范围，移出后不分配",()=>{
	const source={width:1600,height:29900};
	for (const kind of ["mosaic","mask"] as const) {
		const mark={...initialStyle({stroke:32}),kind,points:[{x:0,y:0},{x:1600,y:29900}]};
		const ctx={} as CanvasRenderingContext2D;
		assert.deepEqual(mosaicRegion(bounds(mark,ctx),source),{x:0,y:0,...source});
		assert.equal(mosaicRegion(bounds(translate(mark,1800,0),ctx),source),undefined);
	}
	assert.deepEqual(mosaicRegion({x:-2.5,y:29899,width:5,height:50},source),{x:0,y:29899,width:3,height:1});
});

test("样式读取校验及笔迹移动不修改历史",()=>{
	const options=initialStyle({stroke:999,color:"#00ff11",size:null,strength:-3});
	assert.equal(options.stroke,32);
	assert.equal(options.strength,10);
	assert.equal(options.size,24);
	assert.equal(options.color,"#00ff11");
	const mark={...options,kind:"pen" as const,points:[{x:4,y:8},{x:9,y:11}]};
	assert.deepEqual(translate(mark,8,-1).points,[{x:12,y:7},{x:17,y:10}]);
	assert.equal(mark.points[0].x,4);
});
