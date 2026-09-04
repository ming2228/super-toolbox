import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	createDefaultImageOps,
	defaultExportFormat,
	sourceKindFromFile
} from "./imageToolsTypes.ts";

describe("sourceKindFromFile", () => {
	it("reads mime first, then extension", () => {
		assert.equal(sourceKindFromFile({type: "image/jpeg", name: "x.bin"}), "jpeg");
		assert.equal(sourceKindFromFile({type: "", name: "x.TIFF"}), "tiff");
		assert.equal(sourceKindFromFile({type: "", name: "x.gif"}), "gif");
		assert.equal(sourceKindFromFile({type: "text/plain", name: "x.txt"}), "unknown");
	});
});

describe("createDefaultImageOps", () => {
	it("uses source format for jpeg/png/webp and png otherwise", () => {
		assert.equal(defaultExportFormat("jpeg"), "jpeg");
		assert.equal(defaultExportFormat("gif"), "png");
		assert.equal(defaultExportFormat("unknown"), "png");
		const ops = createDefaultImageOps("tiff");
		assert.equal(ops.trim.enabled, false);
		assert.deepEqual(ops.trim.sides, {top: true, bottom: true, left: true, right: true});
		assert.equal(ops.trim.tolerance, 10);
		assert.equal(ops.crop, null);
		assert.equal(ops.rotateQuarterTurns, 0);
		assert.equal(ops.flipH, false);
		assert.equal(ops.flipV, false);
		assert.equal(ops.resize.mode, "none");
		assert.equal(ops.brightness, 0);
		assert.equal(ops.contrast, 0);
		assert.equal(ops.grayscale, false);
		assert.equal(ops.invert, false);
		assert.equal(ops.export.format, "png");
		assert.equal(ops.export.jpegQuality, 100);
		assert.equal(ops.export.webpLossless, true);
		assert.equal(ops.export.webpQuality, 100);
	});
});
