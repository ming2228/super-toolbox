import {describe,it} from "node:test";
import assert from "node:assert/strict";
import {snapLayerFrame} from "./imageToolsSnap.ts";

describe("canvas layer snapping",()=>{
 const canvas={width:800,height:600};
 it("snaps image edges to canvas edges",()=>{
  assert.deepEqual(snapLayerFrame({x:4,y:397,width:200,height:200},canvas,6),{frame:{x:0,y:400,width:200,height:200},guides:{x:0,y:600}});
 });
 it("snaps the image center to the canvas center",()=>{
  assert.deepEqual(snapLayerFrame({x:303,y:196,width:200,height:200},canvas,6),{frame:{x:300,y:200,width:200,height:200},guides:{x:400,y:300}});
 });
 it("does not attract an image outside the threshold",()=>{
  const frame={x:15,y:20,width:200,height:200};
  assert.deepEqual(snapLayerFrame(frame,canvas,6),{frame,guides:{}});
 });
 it("chooses the nearest anchor and supports images larger than the canvas",()=>{
  assert.deepEqual(snapLayerFrame({x:-101,y:-201,width:1000,height:1000},canvas,6),{frame:{x:-100,y:-200,width:1000,height:1000},guides:{x:400,y:300}});
 });
});
