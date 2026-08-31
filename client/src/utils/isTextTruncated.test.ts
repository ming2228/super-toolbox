import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {isTextTruncated} from "./isTextTruncated.ts";

function fakeEl(scrollWidth: number, clientWidth: number): HTMLElement {
	return {scrollWidth, clientWidth} as HTMLElement;
}

describe("isTextTruncated", () => {
	it("is false when there is no element", () => {
		assert.equal(isTextTruncated(null), false);
	});

	it("is true only when content is wider than the box", () => {
		assert.equal(isTextTruncated(fakeEl(120, 80)), true);
		assert.equal(isTextTruncated(fakeEl(80, 80)), false);
		assert.equal(isTextTruncated(fakeEl(79, 80)), false);
	});
});
