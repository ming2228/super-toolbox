import {test} from "node:test";
import assert from "node:assert/strict";
import {bounds, box, contains, hasEdits, initialStyle, mosaicRegion, moveCrop, resizeCrop, translate} from "./annotations.ts";
import {matchScroll} from "./stitch.ts";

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
