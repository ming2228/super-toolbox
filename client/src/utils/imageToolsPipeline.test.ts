import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {applyImageOps, imageTrimBounds} from "./imageToolsPipeline.ts";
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

describe("RGBA color edge trim", () => {
	for (const [alpha, contentAlpha] of [[0, 128], [128, 255], [255, 128]]) {
		it(`matches alpha ${alpha} exactly and keeps alpha ${contentAlpha}`, () => {
			const src = buf(3, 1, [
				...rgba(23, 64, 178, alpha), ...rgba(23, 64, 178, contentAlpha), ...rgba(23, 64, 178, alpha)
			]);
			const out = applyImageOps(src, baseOps((o) => {
				o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: alpha}};
			}));
			assert.deepEqual(out, buf(1, 1, rgba(23, 64, 178, contentAlpha)));
		});
	}

	it("ignores hidden RGB when both selected and sampled alpha are zero", () => {
		const src = buf(3, 1, [...rgba(255, 0, 9, 0), ...rgba(23, 64, 178, 1), ...rgba(0, 255, 77, 0)]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 0}};
		}));
		assert.deepEqual(out, buf(1, 1, rgba(23, 64, 178, 1)));
	});

	for (const [channel, content] of [
		["red", [24, 64, 178, 255]],
		["green", [23, 65, 178, 255]],
		["blue", [23, 64, 179, 255]]
	] as const) {
		it(`keeps a pixel whose ${channel} differs from the selected nonwhite color`, () => {
			const src = buf(3, 1, [...rgba(23, 64, 178), ...content, ...rgba(23, 64, 178)]);
			const out = applyImageOps(src, baseOps((o) => {
				o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 255}};
			}));
			assert.deepEqual(out, buf(1, 1, [...content]));
		});
	}

	it("maps tolerance percent to a per-channel byte distance including alpha", () => {
		const src = buf(4, 1, [
			...rgba(45, 35, 203, 153), ...rgba(46, 64, 178, 128),
			...rgba(23, 64, 178, 154), ...rgba(23, 64, 178, 153)
		]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 10, color: {r: 20, g: 60, b: 178, a: 128}};
		}));
		assert.deepEqual(out, buf(2, 1, [...rgba(46, 64, 178, 128), ...rgba(23, 64, 178, 154)]));
	});

	it("removes only complete matching rows and columns on selected sides", () => {
		const blue = rgba(23, 64, 178), red = rgba(255, 0, 0);
		const src = buf(3, 3, [...blue, ...blue, ...blue, ...blue, ...red, ...blue, ...blue, ...blue, ...blue]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim = {
				...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 255},
				sides: {top: true, bottom: false, left: true, right: false}
			};
		}));
		assert.deepEqual(out, buf(2, 2, [...red, ...blue, ...blue, ...blue]));
	});

	it("returns an empty image when every pixel matches", () => {
		const src = buf(2, 1, [...rgba(23, 64, 178), ...rgba(23, 64, 178)]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 255}};
		}));
		assert.deepEqual(out, buf(0, 0, []));
	});

	it("retains matching holes inside the content bounds", () => {
		const blue = rgba(23, 64, 178), red = rgba(255, 0, 0);
		const src = buf(5, 3, [
			...blue, ...blue, ...blue, ...blue, ...blue,
			...blue, ...red, ...blue, ...red, ...blue,
			...blue, ...blue, ...blue, ...blue, ...blue
		]);
		const out = applyImageOps(src, baseOps((o) => {
			o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 255}};
		}));
		assert.deepEqual(out, buf(3, 1, [...red, ...blue, ...red]));
	});

	it("exposes the same bounds for previewing and applying edge trim", () => {
		const src = buf(3, 1, [...rgba(23, 64, 178), ...rgba(255, 0, 0), ...rgba(23, 64, 178)]);
		const ops = baseOps((o) => {
			o.trim = {...o.trim, enabled: true, mode: "color", tolerance: 0, color: {r: 23, g: 64, b: 178, a: 255}};
		});
		assert.deepEqual(imageTrimBounds(src, ops.trim), {x: 1, y: 0, width: 1, height: 1});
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
