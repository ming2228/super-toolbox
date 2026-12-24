import {test} from "node:test";
import assert from "node:assert/strict";
import {fitLongImage,keepVisible,zoomLongImage} from "./useLongViewport.ts";

const source = {width:1200,height:12000};
const size = {width:1440,height:940};
const fit = fitLongImage(source,size);

test("长图完整预览按窗口等比适配并避开底部工具栏",()=>{
	for (const viewport of [size,{width:480,height:360},{width:800,height:600}]) {
		for (const image of [source,{width:3200,height:400}]) {
			const area = fitLongImage(image,viewport);
			assert.ok(area.x >= 0 && area.y >= 0);
			assert.ok(area.x+area.width <= viewport.width && area.y+area.height <= viewport.height-120);
			assert.equal(area.x+area.width/2,viewport.width/2);
			assert.ok(Math.abs(area.width/area.height-image.width/image.height)<1e-8);
		}
	}
});

test("光标下的原图像素在连续缩放时保持不动，平移只改变显示坐标",()=>{
	const point = {x:fit.x+fit.width*0.7,y:fit.y+fit.height*0.25};
	let area = fit;
	for (const factor of [1.25,1.09,2,0.9]) {
		area = zoomLongImage(area,source,size,point,factor);
		assert.ok(Math.abs((point.x-area.x)*source.width/area.width-840)<1e-8);
		assert.ok(Math.abs((point.y-area.y)*source.height/area.height-3000)<1e-8);
	}
	const moved = {...area,x:area.x+140,y:area.y+90};
	assert.deepEqual(keepVisible(moved,size),moved);
	assert.deepEqual(source,{width:1200,height:12000});
});

test("缩放有界，拖动后始终能抓到长图并恢复完整预览",()=>{
	const max = zoomLongImage(fit,source,size,{x:720,y:500},1e6);
	assert.equal(max.width,source.width*8);
	assert.equal(max.height,source.height*8);
	const left = keepVisible({...max,x:-1e6,y:-1e6},size);
	const right = keepVisible({...max,x:1e6,y:1e6},size);
	assert.ok(left.x+left.width > 0 && left.y+left.height > 0);
	assert.ok(right.x < size.width && right.y < size.height-120);
	assert.deepEqual(zoomLongImage(left,source,size,{x:10,y:10},0.0001),fit);
});
