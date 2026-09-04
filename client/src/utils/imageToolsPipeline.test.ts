import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {applyImageOps} from "./imageToolsPipeline.ts";
import {createDefaultImageOps, type ImageOps, type PixelBuffer} from "./imageToolsTypes.ts";

function buf(width: number, height: number, pixels: number[]): PixelBuffer {
	return {data: new Uint8ClampedArray(pixels), width, height};
}

function rgba(r: number, g: number, b: number, a = 255): number[] {
	return [r, g, b, a];
}

function baseOps(patch: (ops: ImageOps) => void): ImageOps {
	const ops = createDefaultImageOps("png");
	patch(ops);
	return ops;
}

describe("applyImageOps trim", () => {
	it("trims only selected transparent sides", () => {
		// 3x2: left column transparent, rest red
		const src = buf(3, 2, [
			...rgba(0, 0, 0, 0), ...rgba(255, 0, 0), ...rgba(255, 0, 0),
			...rgba(0, 0, 0, 0), ...rgba(255, 0, 0), ...rgba(255, 0, 0)
		]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim.enabled = true;
			o.trim.mode = "transparent";
			o.trim.sides = {top: false, bottom: false, left: true, right: false};
		}));
		assert.equal(out.width, 2);
		assert.equal(out.height, 2);
		assert.equal(out.data[0], 255);
	});

	it("nearWhite uses tolerance and corner mode uses corner color", () => {
		const whiteBorder = buf(3, 1, [
			...rgba(255, 255, 255), ...rgba(10, 10, 10), ...rgba(255, 255, 255)
		]);
		const near = applyImageOps(whiteBorder, baseOps((o) => {
			o.trim.enabled = true;
			o.trim.mode = "nearWhite";
			o.trim.tolerance = 0;
		}));
		assert.equal(near.width, 1);
		assert.equal(near.data[0], 10);

		const blueBg = buf(3, 1, [
			...rgba(0, 0, 255), ...rgba(255, 0, 0), ...rgba(0, 0, 255)
		]);
		const corner = applyImageOps(blueBg, baseOps((o) => {
			o.trim.enabled = true;
			o.trim.mode = "corner";
			o.trim.tolerance = 0;
		}));
		assert.equal(corner.width, 1);
		assert.equal(corner.data[0], 255);
	});
});

describe("applyImageOps transforms and color", () => {
	it("crops, rotates clockwise, flips, and resizes", () => {
		const src = buf(2, 2, [
			...rgba(255, 0, 0), ...rgba(0, 255, 0),
			...rgba(0, 0, 255), ...rgba(255, 255, 0)
		]);
		const cropped = applyImageOps(src, baseOps((o) => {
			o.crop = {x: 1, y: 0, width: 1, height: 2};
		}));
		assert.equal(cropped.width, 1);
		assert.equal(cropped.height, 2);
		assert.equal(cropped.data[0], 0);
		assert.equal(cropped.data[1], 255);

		const rot = applyImageOps(src, baseOps((o) => {
			o.rotateQuarterTurns = 1;
		}));
		assert.equal(rot.width, 2);
		assert.equal(rot.height, 2);
		// top-left becomes old bottom-left (blue)
		assert.equal(rot.data[2], 255);

		const flip = applyImageOps(src, baseOps((o) => {
			o.flipH = true;
		}));
		assert.equal(flip.data[0], 0);
		assert.equal(flip.data[1], 255);

		const scaled = applyImageOps(src, baseOps((o) => {
			o.resize = {mode: "percent", percent: 50};
		}));
		assert.equal(scaled.width, 1);
		assert.equal(scaled.height, 1);
	});

	it("applies brightness, contrast, grayscale, invert", () => {
		const src = buf(1, 1, rgba(100, 100, 100));
		const bright = applyImageOps(src, baseOps((o) => {
			o.brightness = 100;
		}));
		assert.equal(bright.data[0], 255);

		const gray = applyImageOps(src, baseOps((o) => {
			o.grayscale = true;
		}));
		assert.equal(gray.data[0], gray.data[1]);
		assert.equal(gray.data[1], gray.data[2]);

		const inv = applyImageOps(src, baseOps((o) => {
			o.invert = true;
		}));
		assert.equal(inv.data[0], 155);
	});

	it("skips trim when disabled or no sides selected", () => {
		const src = buf(2, 1, [...rgba(0, 0, 0, 0), ...rgba(1, 2, 3)]);
		const off = applyImageOps(src, baseOps((o) => {
			o.trim.enabled = false;
		}));
		assert.equal(off.width, 2);
		const none = applyImageOps(src, baseOps((o) => {
			o.trim.enabled = true;
			o.trim.sides = {top: false, bottom: false, left: false, right: false};
		}));
		assert.equal(none.width, 2);
	});
});
