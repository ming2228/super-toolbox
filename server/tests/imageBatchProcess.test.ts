import {describe,it} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {batchLayout,createBatchSettings,resolveBatchCrop,validateBatchSettings,type BatchSettings} from "../../shared/imageBatch.ts";
import {analyzeBatchColorReference,processBatchImage} from "../src/utils/imageBatchProcess.ts";

const settings=(patch:Partial<BatchSettings>={})=>({...createBatchSettings(),...patch});
const image=(width:number,height:number)=>sharp({create:{width,height,channels:4,background:'#ff0000'}}).png().toBuffer();
describe('batch color replacement', () => {
 it('extracts exact semi-transparent RGB from PNG and TIFF using the same decode as batch processing', async () => {
  const raw=Buffer.from([23,64,178,128, 23,64,178,64, 23,64,178,255]);
  for(const format of ['png','tiff'] as const) {
   const pipeline=sharp(raw,{raw:{width:3,height:1,channels:4}});
   const input=await (format==='tiff'?pipeline.tiff({compression:'none'}):pipeline.png()).toBuffer();
   const reference=await analyzeBatchColorReference(input);
   assert.deepEqual(reference.palette.colors.map(entry=>entry.color),['#1740b2']);
   assert.deepEqual(reference.preview.data,[...raw]);
   const result=await processBatchImage(input,settings({operation:'colorReplace',colorReplace:{tolerance:0,rules:[{from:reference.palette.colors[0].color,to:'#00ff00'}]}}));
   const out=await sharp(result.data).ensureAlpha().raw().toBuffer();
   assert.deepEqual([...out],[0,255,0,128, 0,255,0,64, 0,255,0,255]);
  }
 });
 it('replaces multiple source colors, preserves alpha and ignores other operation drafts', async () => {
  const config = createBatchSettings();
  const source = await sharp(Buffer.from([255,0,0,255, 0,0,255,128, 255,255,255,255]), {raw:{width:3,height:1,channels:4}}).png().toBuffer();
  const result = await processBatchImage(source, settings({operation:'colorReplace',
   crop:{...config.crop,mode:'free',x:1,width:1,height:1},resize:{...config.resize,mode:'width',width:100},
   colorReplace:{tolerance:0,rules:[{from:'#ff0000',to:'#00ff00'},{from:'#0000ff',to:'#ff0000'}]}
  }));
  assert.deepEqual([result.width,result.height], [3,1]);
  const pixels = await sharp(result.data).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels], [0,255,0,255, 255,0,0,128, 255,255,255,255]);
 });
 it('leaves unmatched images alone and does not apply replacement when another operation is selected', async () => {
  const mapping = {tolerance:0,rules:[{from:'#0000ff',to:'#00ff00'}]};
  const unchanged = await processBatchImage(await image(2,1), settings({operation:'colorReplace',colorReplace:mapping}));
  assert.deepEqual([...(await sharp(unchanged.data).raw().toBuffer()).subarray(0,4)], [255,0,0,255]);
  const cropped = await processBatchImage(await image(2,1), settings({operation:'crop',colorReplace:{tolerance:0,rules:[{from:'#ff0000',to:'#00ff00'}]}}));
  assert.deepEqual([...(await sharp(cropped.data).raw().toBuffer()).subarray(0,4)], [255,0,0,255]);
 });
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
});
describe("Node batch processing pixels",()=>{
 it("limits transparent/color edge trimming to the allowed axis and selected sides",async()=>{
  const config=createBatchSettings(),pixels=Buffer.alloc(6*6*4);
  for(let y=1;y<5;y++)for(let x=1;x<5;x++)pixels.set([0,0,255,255],(y*6+x)*4);
  const transparent=await sharp(pixels,{raw:{width:6,height:6,channels:4}}).png().toBuffer();
  for(const mode of ['transparent','color'] as const) {
   const source=mode==='color'?await sharp(transparent).flatten({background:'#ffffff'}).png().toBuffer():transparent;
   const axisCrop={...config.resize.axisCrop,mode,tolerance:0};
   const y=await processBatchImage(source,settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:10,axisCrop}}));
   assert.deepEqual([y.width,y.height],[10,4]);
   const x=await processBatchImage(source,settings({operation:'resize',resize:{...config.resize,mode:'padHeight',height:10,axisCrop}}));
   assert.deepEqual([x.width,x.height],[4,10]);
   const top=await processBatchImage(source,settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:10,axisCrop:{...axisCrop,sides:{top:true,bottom:false,left:true,right:true}}}}));
   assert.deepEqual([top.width,top.height],[10,5]);
  }
 });
 it("validates edge crop settings and disables them for other size functions",async()=>{
  const config=createBatchSettings(),axisCrop={...config.resize.axisCrop,mode:'color' as const,color:{r:255,g:0,b:0,a:255},tolerance:0};
  assert.throws(()=>validateBatchSettings({operation:'resize',resize:{mode:'padWidth',axisCrop:{mode:'invalid'}}}));
  assert.equal(validateBatchSettings({operation:'resize',resize:{mode:'width',axisCrop}}).resize.axisCrop.mode,'none');
  const result=await processBatchImage(await image(8,6),settings({operation:'resize',resize:{...config.resize,mode:'width',width:16,axisCrop}}));
  assert.deepEqual([result.width,result.height],[16,12]);
  await assert.rejects(async()=>processBatchImage(await image(8,6),settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:12,axisCrop}})),/剩余|为空/);
 });
 it("does not trim the orthogonal sides when allowed directions are disabled",async()=>{
  const config=createBatchSettings(),blank=await sharp({create:{width:6,height:6,channels:4,background:'#00000000'}}).png().toBuffer();
  const axisCrop={...config.resize.axisCrop,mode:'transparent' as const};
  const y=await processBatchImage(blank,settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:10,axisCrop:{...axisCrop,sides:{top:false,bottom:false,left:true,right:true}}}}));
  assert.deepEqual([y.width,y.height],[10,6]);
  const x=await processBatchImage(blank,settings({operation:'resize',resize:{...config.resize,mode:'padHeight',height:10,axisCrop:{...axisCrop,sides:{top:true,bottom:true,left:false,right:false}}}}));
  assert.deepEqual([x.width,x.height],[6,10]);
  await assert.rejects(()=>processBatchImage(blank,settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:10,axisCrop}})),/剩余|为空/);
 });
 it("executes only the selected function even when both parameter drafts exist",async()=>{
  const config=createBatchSettings();
  const drafts={crop:{...config.crop,mode:'free' as const,x:2,y:1,width:4,height:3},resize:{...config.resize,mode:'width' as const,width:12}};
  const crop=await processBatchImage(await image(8,4),settings({...drafts,operation:'crop'}));
  assert.deepEqual([crop.width,crop.height],[4,3]);
  const resize=await processBatchImage(await image(8,4),settings({...drafts,operation:'resize'}));
  assert.deepEqual([resize.width,resize.height],[12,6]);
  assert.equal(validateBatchSettings({...drafts,operation:'crop'}).resize.mode,'none');
  assert.equal(validateBatchSettings({...drafts,operation:'resize'}).crop.mode,'none');
  assert.throws(()=>validateBatchSettings({operation:'both'}));
 });
 it("preserves transparent padding and selected image placement",async()=>{
  const config=createBatchSettings();
  const result=await processBatchImage(await image(2,1),settings({operation:'resize',resize:{...config.resize,mode:'padWidth',width:4,alignX:'end'}}));
  const pixels=await sharp(result.data).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels],[0,0,0,0,0,0,0,0,255,0,0,255,255,0,0,255]);
 });
 it("matches strict alpha trimming and color tolerance with the single image editor",async()=>{
  const pixels=Buffer.alloc(5*5*4);
  for(let y=1;y<4;y++)for(let x=1;x<4;x++)pixels.set([0,0,255,255],(y*5+x)*4);
  const source=await sharp(pixels,{raw:{width:5,height:5,channels:4}}).png().toBuffer();
  const config=createBatchSettings();
  const transparent=await processBatchImage(source,settings({crop:{...config.crop,mode:'transparent'}}));
  assert.deepEqual([transparent.width,transparent.height],[3,3]);
  const white=await sharp(source).flatten({background:'#ffffff'}).png().toBuffer();
  const color=await processBatchImage(white,settings({crop:{...config.crop,mode:'color',tolerance:0}}));
  assert.deepEqual([color.width,color.height],[3,3]);
  await assert.rejects(async()=>processBatchImage(await image(2,2),settings({crop:{...config.crop,mode:'color',color:{r:255,g:0,b:0,a:255},tolerance:0}})),/剩余|为空/);
 });
 it("uses chosen background and JPEG matte",async()=>{
  const config=createBatchSettings();
  const result=await processBatchImage(await image(2,1),settings({operation:'resize',background:'#0000ff',resize:{...config.resize,mode:'padWidth',width:4,alignX:'start'}}));
  const pixels=await sharp(result.data).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels.subarray(12,16)],[0,0,255,255]);
  const jpeg=await processBatchImage(await sharp({create:{width:2,height:2,channels:4,background:'#00000000'}}).png().toBuffer(),settings({format:'jpeg',jpegMatte:'#00ff00',quality:100}));
  const jpg=await sharp(jpeg.data).raw().toBuffer();
  assert.ok(jpg[1]>250 && jpg[0]<5 && jpg[2]<5);
 });
 it("applies EXIF orientation before crop dimensions",async()=>{
  const source=await sharp(await image(2,3)).jpeg().withMetadata({orientation:6}).toBuffer();
  const result=await processBatchImage(source,settings());
  assert.deepEqual([result.width,result.height,result.extension],[3,2,'.jpg']);
 });
});
