import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {createDefaultImageOps} from "./imageToolsTypes.ts";
import {cropRectFromDrag, invalidateOnImageSwitch, scaleOpsForPreview, setCurrentId} from "./imageToolsList.ts";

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
