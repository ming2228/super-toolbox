import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {createDefaultImageOps} from "./imageToolsTypes.ts";
import {
	cachedDownscaleForPreview,
	cropRectFromDrag,
	invalidateOnImageSwitch,
	scaleOpsForPreview,
	setCurrentId
} from "./imageToolsList.ts";
import type {PixelBuffer} from "./imageToolsTypes.ts";

describe("setCurrentId", () => {
	it("switches to an existing id without dropping other ids", () => {
		const available = ["a", "b", "c"];
		assert.equal(setCurrentId("b", available), "b");
		assert.deepEqual(available, ["a", "b", "c"]);
		assert.equal(setCurrentId("c", available), "c");
		assert.deepEqual(available, ["a", "b", "c"]);
	});

	it("falls back to the first id when the requested id is missing", () => {
		assert.equal(setCurrentId("z", ["a", "b"]), "a");
		assert.equal(setCurrentId("z", []), "");
	});
});

describe("invalidateOnImageSwitch", () => {
	it("bumps apply generation and clears preview plus crop-drag", () => {
		const next = invalidateOnImageSwitch(3);
		assert.equal(next.applyGen, 4);
		assert.equal(next.preview, null);
		assert.equal(next.draftCrop, null);
		assert.equal(next.cropDrag, null);
		assert.equal(invalidateOnImageSwitch(next.applyGen).applyGen, 5);
	});
});

describe("cropRectFromDrag", () => {
	it("starts at the image origin when dragging in from the surrounding preview", () => {
		assert.deepEqual(cropRectFromDrag(-100, -20, 720, 1584, 1440, 3168), {x: 0, y: 0, width: 720, height: 1584});
	});
	it("clips reverse drags across the entire image to its exact edges", () => {
		assert.deepEqual(cropRectFromDrag(1600, 3300, -100, -20, 1440, 3168), {x: 0, y: 0, width: 1440, height: 3168});
	});
	it("ignores a drag wholly outside the image", () => {
		assert.equal(cropRectFromDrag(-100, 100, -20, 300, 1440, 3168), null);
		assert.equal(cropRectFromDrag(1500, 100, 1600, 300, 1440, 3168), null);
	});
	it("stores the rectangle in post-trim pixel space and clamps to bounds", () => {
		assert.deepEqual(cropRectFromDrag(10, 20, 40, 80, 100, 90), {x: 10, y: 20, width: 30, height: 60});
		assert.deepEqual(cropRectFromDrag(90, 80, -10, -20, 50, 40), {x: 0, y: 0, width: 50, height: 40});
		assert.equal(cropRectFromDrag(5, 5, 5, 8, 20, 20), null);
	});
});

describe("scaleOpsForPreview", () => {
	it("scales crop and pixel resize to match a downscaled source", () => {
		const ops = createDefaultImageOps("png");
		ops.crop = {x: 10, y: 20, width: 40, height: 80};
		ops.resize = {mode: "pixels", width: 200, height: 100};
		const scaled = scaleOpsForPreview(ops, 0.5);
		assert.deepEqual(scaled.crop, {x: 5, y: 10, width: 20, height: 40});
		assert.deepEqual(scaled.resize, {mode: "pixels", width: 100, height: 50});
		assert.equal(ops.crop.width, 40);
		assert.equal(scaleOpsForPreview(ops, 1).crop?.width, 40);
	});
});

function rgbaBuffer(width: number, height: number, fill = 9): PixelBuffer {
	const data = new Uint8ClampedArray(width * height * 4);
	data.fill(fill);
	return {data, width, height};
}

describe("cachedDownscaleForPreview", () => {
	it("reuses the same downscaled buffer for the same id and source identity", () => {
		const cache = new Map();
		const src = rgbaBuffer(4, 2, 11);
		const first = cachedDownscaleForPreview(cache, "a", src, 2);
		const second = cachedDownscaleForPreview(cache, "a", src, 2);
		assert.equal(first.scale, 0.5);
		assert.equal(first.buffer.width, 2);
		assert.equal(first.buffer.height, 1);
		assert.equal(second.buffer, first.buffer);
		assert.equal(second.scale, first.scale);
	});

	it("recomputes when the source identity for an id changes", () => {
		const cache = new Map();
		const src1 = rgbaBuffer(4, 2, 11);
		const src2 = rgbaBuffer(4, 2, 22);
		const first = cachedDownscaleForPreview(cache, "a", src1, 2);
		const second = cachedDownscaleForPreview(cache, "a", src2, 2);
		assert.notEqual(second.buffer, first.buffer);
		assert.equal(second.buffer.data[0], 22);
	});
});
