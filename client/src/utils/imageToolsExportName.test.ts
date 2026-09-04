import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {exportDownloadFileName} from "./imageToolsExportName.ts";

describe("exportDownloadFileName", () => {
	it("replaces any extension and lowercases the new one", () => {
		assert.equal(exportDownloadFileName("photo.PNG", "jpeg"), "photo.jpg");
		assert.equal(exportDownloadFileName("a.webp", "png"), "a.png");
		assert.equal(exportDownloadFileName("b.jpeg", "webp"), "b.webp");
	});

	it("appends an extension when the name has none", () => {
		assert.equal(exportDownloadFileName("noext", "jpeg"), "noext.jpg");
		assert.equal(exportDownloadFileName("noext", "png"), "noext.png");
		assert.equal(exportDownloadFileName("noext", "webp"), "noext.webp");
	});
});
