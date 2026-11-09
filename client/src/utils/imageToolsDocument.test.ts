import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
 addImageLayers, createImageDocument, createImageLayer, createDocumentHistory,
 commitDocument, endHistoryGroup, undoDocument, redoDocument, patchLayer,
 updateCanvas, removeLayer, moveLayer, hitTestLayer, resizeLayerFrame, validCanvasSize
} from "./imageToolsDocument.ts";

const source = {width: 100, height: 100, data: new Uint8ClampedArray(40000)};
const layer = (id: string) => createImageLayer(id, `${id}.png`, "png", source);

describe("image document", () => {
 it("initializes from the first image and keeps a 100x100 layer on a 200x200 canvas", () => {
  const first = addImageLayers(createImageDocument(), [layer("a")]);
  assert.equal(first.canvas.width, 100);
  const doc = addImageLayers(updateCanvas(first, {width: 200, height: 200}), [layer("b")]);
  assert.deepEqual(doc.layers[1].frame, {x: 50, y: 50, width: 100, height: 100});
  assert.equal(doc.layers[1].source, source);
  assert.equal(doc.canvas.width, 200);
 });
 it("preserves an explicitly set empty canvas on import", () => {
  const doc = addImageLayers(updateCanvas(createImageDocument(), {width: 200, height: 200}), [layer("a")]);
  assert.equal(doc.canvas.width, 200);
  assert.equal(doc.layers[0].frame.x, 50);
 });
 it("hits the frontmost visible layer and handles order, hidden layers, and deleting all", () => {
  let doc = addImageLayers(createImageDocument(), [layer("a"), layer("b")]);
  assert.equal(hitTestLayer(doc.layers, 50, 50)?.id, "b");
  doc = moveLayer(doc, "a", 1);
  assert.equal(hitTestLayer(doc.layers, 50, 50)?.id, "a");
  doc = patchLayer(doc, "a", {visible: false});
  assert.equal(hitTestLayer(doc.layers, 50, 50)?.id, "b");
  doc = removeLayer(removeLayer(doc, "a"), "b");
  assert.equal(doc.selectedId, null);
  assert.equal(doc.layers.length, 0);
  assert.equal(doc.canvas.width, 100);
 });
 it("anchors the opposite corner when resizing and prevents negative dimensions", () => {
  const frame = {x: 50, y: 50, width: 100, height: 100};
  assert.deepEqual(resizeLayerFrame(frame, "nw", -50, -50, true), {x: 0, y: 0, width: 150, height: 150});
  const tiny = resizeLayerFrame(frame, "nw", 500, 500, true);
  assert.equal(tiny.width, 1);
  assert.equal(tiny.x + tiny.width, 150);
  assert.equal(resizeLayerFrame(frame, "se", 100, 0, false).height, 100);
 });
 it("rejects zero, fractional, nonfinite and oversized canvas allocations", () => {
  assert.equal(validCanvasSize(200, 200), true);
  for (const [w,h] of [[0,1],[1.5,2],[Infinity,2],[20000,1],[16384,16384]]) {
   assert.equal(validCanvasSize(w,h), false);
  }
 });
});

describe("document history", () => {
 it("undoes a whole gesture, redoes it, shares source pixels, and discards a divergent future", () => {
  const doc = addImageLayers(createImageDocument(), [layer("a")]);
  let h = createDocumentHistory(doc);
  h = commitDocument(h, patchLayer(h.present, "a", {frame: {x: 1,y: 0,width:100,height:100}}), "drag");
  h = commitDocument(h, patchLayer(h.present, "a", {frame: {x: 20,y: 0,width:100,height:100}}), "drag");
  h = endHistoryGroup(h);
  assert.equal(h.past.length, 1);
  h = undoDocument(h);
  assert.equal(h.present.layers[0].frame.x, 0);
  h = redoDocument(h);
  assert.equal(h.present.layers[0].frame.x, 20);
  assert.equal(h.present.layers[0].source, source);
  h = undoDocument(h);
  h = commitDocument(h, patchLayer(h.present, "a", {visible: false}));
  assert.equal(h.future.length, 0);
  assert.equal(h.present.layers[0].visible, false);
 });
 it("restores imported and deleted layers, and limits history to 100 steps", () => {
  let h = createDocumentHistory(createImageDocument());
  h = commitDocument(h, addImageLayers(h.present, [layer("a")]));
  h = commitDocument(h, removeLayer(h.present, "a"));
  h = undoDocument(h);
  assert.equal(h.present.layers[0].id, "a");
  h = undoDocument(h);
  assert.equal(h.present.layers.length, 0);
  for(let i=1;i<=120;i++) h = commitDocument(h, updateCanvas(h.present,{width:i}));
  assert.equal(h.past.length, 100);
 });
});
