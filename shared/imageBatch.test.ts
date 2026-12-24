import {describe,it} from "node:test";
import assert from "node:assert/strict";
import {batchLayout,createBatchSettings,planBatchImage,resolveBatchCrop,validateBatchSettings} from "./imageBatch.ts";

describe('batch color replacement', () => {
 it('rejects missing and invalid replacement rules at the batch boundary', () => {
  assert.throws(() => validateBatchSettings({operation:'colorReplace'}), /替换规则/);
  assert.throws(() => validateBatchSettings({operation:'colorReplace',colorReplace:{rules:[{from:'bad',to:'#ffffff'}]}}), /颜色/);
 });
 it('ignores invalid inactive color drafts when the selected operation is crop or resize', () => {
  assert.equal(validateBatchSettings({operation:'crop',colorReplace:{rules:[{from:'bad',to:'bad'}]}}).colorReplace.rules.length, 0);
  assert.equal(validateBatchSettings({operation:'resize',colorReplace:{tolerance:-1}}).colorReplace.rules.length, 0);
 });
});
describe("batch image geometry",()=>{
 it("reads pixels only for edge crops and limits the padding crop to its selected axis",()=>{
  const pixels={width:3,height:3,data:new Uint8ClampedArray(36)};
  const crop=validateBatchSettings({crop:{mode:'free',x:1,y:1,width:2,height:2}});
  assert.deepEqual(planBatchImage(3,3,crop,()=>assert.fail('unexpected pixel read')).rect,{x:1,y:1,width:2,height:2});
  const padding=(mode:string)=>validateBatchSettings({operation:'resize',resize:{mode,axisCrop:{mode:'transparent'}}});
  assert.throws(()=>planBatchImage(3,3,padding('padWidth'),()=>pixels),/没有剩余/);
  pixels.data[19]=255;
  assert.deepEqual(planBatchImage(3,3,padding('padWidth'),()=>pixels).rect,{x:0,y:1,width:3,height:1});
  assert.deepEqual(planBatchImage(3,3,padding('padHeight'),()=>pixels).rect,{x:1,y:0,width:1,height:3});
 });
 it("rejects free crops for padding axes while retaining standalone pixel/percentage crop",()=>{
  const config=createBatchSettings();assert.equal(config.resize.axisCrop.mode,'none');
  for(const unit of ['pixels','percent']) {
   assert.throws(()=>validateBatchSettings({operation:'resize',resize:{mode:'padWidth',axisCrop:{mode:'free',unit,width:20,height:20}}}),/自由裁切/);
   assert.equal(validateBatchSettings({operation:'crop',crop:{mode:'free',unit,width:20,height:20}}).crop.mode,'free');
  }
 });
 it("keeps proportions for fixed height and fixed width, including enlargement",()=>{
  const resize=createBatchSettings().resize;
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'height',height:100}),{width:200,height:100,imageWidth:200,imageHeight:100,x:0,y:0});
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'width',width:800}),{width:800,height:400,imageWidth:800,imageHeight:400,x:0,y:0});
 });
 it("pads width/height without enlarging and shrinks oversized images",()=>{
  const resize=createBatchSettings().resize;
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padWidth',width:600}),{width:600,height:200,imageWidth:400,imageHeight:200,x:100,y:0});
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padWidth',width:200}),{width:200,height:100,imageWidth:200,imageHeight:100,x:0,y:0});
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padHeight',height:300}),{width:400,height:300,imageWidth:400,imageHeight:200,x:0,y:50});
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padHeight',height:100}),{width:200,height:100,imageWidth:200,imageHeight:100,x:0,y:0});
 });
 it("fits both dimensions in one calculation and clamps custom offsets",()=>{
  const resize=createBatchSettings().resize;
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padBoth',width:100,height:100}),{width:100,height:100,imageWidth:100,imageHeight:50,x:0,y:25});
  assert.deepEqual(batchLayout(400,200,{...resize,mode:'padBoth',width:1000,height:1000,alignX:'offset',x:900,alignY:'start'}),{width:1000,height:1000,imageWidth:400,imageHeight:200,x:600,y:0});
 });
 it("resolves pixel and percent crops per source and rejects empty intersection",()=>{
  const crop=createBatchSettings().crop;
  assert.deepEqual(resolveBatchCrop(100,80,{...crop,mode:'free',x:80,y:10,width:100,height:30}),{x:80,y:10,width:20,height:30});
  assert.deepEqual(resolveBatchCrop(200,100,{...crop,mode:'free',unit:'percent',x:25,y:10,width:50,height:80}),{x:50,y:10,width:100,height:80});
  assert.throws(()=>resolveBatchCrop(10,10,{...crop,mode:'free',x:20}),/范围|区域/);
 });
 it("rejects invalid settings and excessive allocations",()=>{
  for(const value of [{resize:{mode:'bogus'}},{crop:{unit:'bogus'}},{crop:{mode:'free',width:0}},{resize:{mode:'width',width:Infinity}},{resize:{alignX:'bogus'}},{format:'gif'},{quality:0},{background:'nope'}]) assert.throws(()=>validateBatchSettings(value));
  assert.throws(()=>batchLayout(1,16384,{...createBatchSettings().resize,mode:'width',width:16384}),/尺寸|像素/);
  assert.equal(validateBatchSettings({}).crop.unit,'pixels');
 });
 it("validates edge crop settings and disables them for other size functions",()=>{
  const config=createBatchSettings(),axisCrop={...config.resize.axisCrop,mode:'color' as const,color:{r:255,g:0,b:0,a:255},tolerance:0};
  assert.throws(()=>validateBatchSettings({operation:'resize',resize:{mode:'padWidth',axisCrop:{mode:'invalid'}}}));
  assert.equal(validateBatchSettings({operation:'resize',resize:{mode:'width',axisCrop}}).resize.axisCrop.mode,'none');
 });
});
