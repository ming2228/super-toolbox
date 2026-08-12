import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {isImage, isVideo} from "../src/utils/localFilesMedia.ts";

describe("localFilesMedia", () => {
	it("detects images by extension", () => {
		assert.equal(isImage("a.PNG"), true);
		assert.equal(isImage("/x/y/photo.webp"), true);
		assert.equal(isImage("a.mp4"), false);
	});
	it("detects videos by extension", () => {
		assert.equal(isVideo("a.mp4"), true);
		assert.equal(isVideo("a.jpg"), false);
	});
});
