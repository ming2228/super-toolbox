import {it} from "node:test";
import assert from "node:assert/strict";
import {drawImageComposition, cropLayerOps, croppedLayerFrame} from "./imageToolsRender.ts";
import {addImageLayers, createImageDocument, createImageLayer, patchLayer, updateCanvas} from "./imageToolsDocument.ts";

const source = {width: 100, height: 100, data: new Uint8ClampedArray(40000)};
const a = createImageLayer("a", "a.png", "png", source);
const b = createImageLayer("b", "b.png", "png", source);

it("shows alpha backgrounds over the preview checkerboard while exports retain their own alpha", () => {
 const checker = {} as CanvasPattern;
 const paint = (background: string, preview: boolean) => {
  let pixel = [0, 0, 0, 0];
  const ctx = {save(){},restore(){},beginPath(){},rect(){},clip(){},
   clearRect(){pixel=[0,0,0,0];}, fillStyle: "" as string | CanvasPattern,
   fillRect(){
    const color = this.fillStyle === checker ? [40,40,40,1] :
     String(this.fillStyle).replace(/rgba?\(|\)/g, "").split(",").map(Number);
    const alpha = color[3] + pixel[3] * (1-color[3]);
    pixel = [...color.slice(0,3).map((value,index)=>alpha ? (value*color[3]+pixel[index]*pixel[3]*(1-color[3]))/alpha : 0),alpha];
   },imageSmoothingEnabled:false, drawImage(){}} as unknown as CanvasRenderingContext2D;
  drawImageComposition(ctx,updateCanvas(createImageDocument(),{width:1,height:1,background}),()=>undefined,
   preview ? {transparentFill:checker} : {});
  return pixel;
 };
 assert.deepEqual(paint("rgba(200,100,50,0.5)",true),[120,70,45,1]);
 assert.deepEqual(paint("rgba(200,100,50,0.5)",false),[200,100,50,0.5]);
 assert.deepEqual(paint("rgba(200,100,50,0)",true),[40,40,40,1]);
 assert.deepEqual(paint("rgba(200,100,50,0)",false),[0,0,0,0]);
});

it("draws visible layers in order at exact canvas coordinates with clipping and no selection marks", () => {
 const calls: unknown[][] = [];
 const ctx = {save(){}, restore(){}, beginPath(){}, rect(...args: number[]){calls.push(["clipRect",...args]);},clip(){},
  clearRect(...args: number[]){calls.push(["clear",...args]);},
  fillRect(...args: number[]){calls.push(["fill",this.fillStyle,...args]);},fillStyle: "",imageSmoothingEnabled: false,
  drawImage(...args: unknown[]){calls.push(["image",...args]);}} as unknown as CanvasRenderingContext2D;
 let doc = addImageLayers(updateCanvas(createImageDocument(),{width:200,height:200}),[a,b]);
 doc = patchLayer(doc,"a",{frame:{x:-10,y:20,width:100,height:100}});
 drawImageComposition(ctx,doc, l => l.id as unknown as CanvasImageSource);
 assert.deepEqual(calls.filter(c=>c[0]==="image"), [["image","a",-10,20,100,100],["image","b",50,50,100,100]]);
 assert.ok(calls.some(c=>JSON.stringify(c) === JSON.stringify(["clipRect",0,0,200,200])));
 calls.length=0;
 drawImageComposition(ctx,patchLayer(doc,"b",{visible:false}),l => l.id as unknown as CanvasImageSource,{jpegBackground:true});
 assert.equal(calls.filter(c=>c[0]==="image").length,1);
 assert.deepEqual(calls.find(c=>c[0]==="fill"),["fill","#ffffff",0,0,200,200]);
});

it("prepares crop pixels without applying the old crop or transforms and retains color settings", () => {
 const ops = {...a.ops,crop:{x:20,y:20,width:40,height:40},rotateQuarterTurns:1 as const, flipH:true,brightness:10};
 const prepared = cropLayerOps(ops);
 assert.equal(prepared.crop,null);
 assert.equal(prepared.rotateQuarterTurns,0);
 assert.equal(prepared.flipH,false);
 assert.equal(prepared.brightness,10);
 assert.deepEqual(croppedLayerFrame({x:50,y:50,width:200,height:100}, {width:100,height:50},{width:50,height:25}),
  {x:50,y:50,width:100,height:50});
});
