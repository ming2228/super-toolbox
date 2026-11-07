import {describe,it} from "node:test";
import assert from "node:assert/strict";
import {createDefaultImageOps, type PixelBuffer} from "./imageToolsTypes.ts";
import {applyImageOps} from "./imageToolsPipeline.ts";
import {createCropSettings,cropOpsFromSettings,cropRectForSettings,sampleImageColor,rgbaColorCss} from "./imageToolsCrop.ts";

function borderedImage():PixelBuffer {
	const data=new Uint8ClampedArray(5*4*4).fill(255);
	for(let y=1;y<3;y++) for(let x=1;x<4;x++) data.set([x*30,y*40,10,255],(y*5+x)*4);
	return {width:5,height:4,data};
}

describe("crop dialog modes",()=>{
	it("defaults to free crop without erasing the result of an existing trim and crop",()=>{
		const source=borderedImage();
		const ops=createDefaultImageOps("png");
		ops.trim={...ops.trim,enabled:true,mode:"nearWhite",tolerance:0};
		ops.crop={x:1,y:0,width:2,height:1};
		ops.rotateQuarterTurns=1;ops.flipH=true;ops.brightness=10;
		const settings=createCropSettings(source,ops);
		assert.equal(settings.mode,"free");
		assert.deepEqual(settings.freeCrop,{x:2,y:1,width:2,height:1});
		const next=cropOpsFromSettings(ops,settings);
		assert.equal(next.trim.enabled,false);
		assert.deepEqual(applyImageOps(source,next),applyImageOps(source,ops));
		assert.equal(ops.trim.enabled,true);
	});
	it("starts an unedited image with its full dimensions and keeps free selection when computing auto modes",()=>{
		const source=borderedImage();const ops=createDefaultImageOps("png");
		const settings=createCropSettings(source,ops);
		assert.equal(settings.freeCrop,null);
		assert.deepEqual(cropRectForSettings(source,settings),{x:0,y:0,width:5,height:4});
		settings.freeCrop={x:1,y:1,width:2,height:2};
		const auto={...settings,mode:"color" as const,color:{r:255,g:255,b:255,a:255},tolerance:0};
		assert.deepEqual(cropRectForSettings(source,auto),{x:1,y:1,width:3,height:2});
		assert.equal(cropOpsFromSettings(ops,auto).crop,null);
		assert.deepEqual(cropOpsFromSettings(ops,settings).crop,{x:1,y:1,width:2,height:2});
	});
	it("makes transparent mode strict alpha-zero cropping rather than a manual crop",()=>{
		const source={width:3,height:1,data:new Uint8ClampedArray([0,0,0,0,20,40,60,128,0,0,0,0])};
		const ops=createDefaultImageOps("png");
		const settings={...createCropSettings(source,ops),mode:"transparent" as const};
		assert.deepEqual(cropRectForSettings(source,settings),{x:1,y:0,width:1,height:1});
		const next=cropOpsFromSettings(ops,settings);
		assert.equal(next.trim.enabled,true);assert.equal(next.trim.mode,"transparent");assert.equal(next.crop,null);
	});
});

describe("image color sampling",()=>{
	it("samples original RGBA including invisible RGB and exact half-transparent alpha",()=>{
		const source={width:2,height:1,data:new Uint8ClampedArray([20,40,60,0,100,120,140,128])};
		assert.deepEqual(sampleImageColor(source,0.2,0.4),{r:20,g:40,b:60,a:0});
		assert.deepEqual(sampleImageColor(source,1.9,0.1),{r:100,g:120,b:140,a:128});
		assert.equal(sampleImageColor(source,-1,0),null);
		assert.equal(sampleImageColor(source,2,0),null);
		assert.equal(sampleImageColor(source,NaN,0),null);
		assert.equal(rgbaColorCss({r:1,g:2,b:3,a:128}),`rgba(1, 2, 3, ${128/255})`);
	});
});
