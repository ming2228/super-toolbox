import assert from "node:assert/strict";
import {test} from "node:test";
import {defaultWatermark, drawWatermark, normalizeWatermark} from "./watermark.ts";
import {defaultLevels, enhancePixels} from "./enhance.ts";

test("invalid or missing preferences are inert and numeric limits survive restoration", () => {
	assert.deepEqual(normalizeWatermark(null), defaultWatermark);
	const restored = normalizeWatermark({mode: "unknown", visible: {opacity: Infinity}, hidden: {opacity: 86, position: -5}});
	assert.equal(restored.mode, "off");
	assert.equal(restored.visible.opacity, defaultWatermark.visible.opacity);
	assert.equal(restored.hidden.opacity, 5);
	assert.equal(restored.hidden.position, 0);
});

test("disabled and blank layers draw nothing, dual mode uses separate styles and text", () => {
	const stamps: [string, number][] = [];
	const ctx = {
		canvas: {width: 500, height: 500}, globalAlpha: 1,
		save() {}, restore() {}, resetTransform() {}, translate() {}, rotate() {}, scale() {},
		measureText() {return {width: 40, actualBoundingBoxLeft: 20, actualBoundingBoxRight: 20,
			actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 10};},
		fillText(text: string) {stamps.push([text, this.globalAlpha]);}
	};
	const target = ctx as unknown as CanvasRenderingContext2D;
	const options = normalizeWatermark({visible: {layout: "single", text: "A", opacity: 50}, hidden: {layout: "single", text: "B", opacity: 2}});
	drawWatermark(target, options);
	drawWatermark(target, {...defaultWatermark, mode: "both"});
	assert.deepEqual(stamps, []);
	drawWatermark(target, {...options, mode: "both"});
	assert.deepEqual(stamps, [["A", 0.5], ["B", 0.02]]);
});

test("difference levels enhance purple and green deviations against light and dark grays", () => {
	const pixels = new Uint8ClampedArray([255, 252, 255, 255, 0, 3, 0, 255, 128, 128, 128, 42]);
	enhancePixels(pixels, defaultLevels);
	assert.deepEqual([...pixels], [223, 223, 223, 255, 32, 32, 32, 255, 128, 128, 128, 42]);
});

test("inverted color levels clamp values, alpha analysis exposes transparency", () => {
	const pixels = new Uint8ClampedArray([8, 20, 255, 42]);
	enhancePixels(pixels, {channel: "rgb", black: 10, white: 30, invert: true});
	assert.deepEqual([...pixels], [255, 128, 0, 42]);
	enhancePixels(pixels, {channel: "alpha", black: 0, white: 255, invert: false});
	assert.deepEqual([...pixels], [42, 42, 42, 255]);
});
