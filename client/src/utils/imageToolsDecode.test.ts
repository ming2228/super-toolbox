import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {sourceKindFromFile} from "./imageToolsTypes.ts";
import {decodeImageFile} from "./imageToolsDecode.ts";

describe("decode uses sourceKindFromFile", () => {
	it("classifies tiff so the UI can mark decodeError without affecting other files", () => {
		assert.equal(sourceKindFromFile({type: "", name: "scan.tiff"}), "tiff");
	});

	it("returns 无法解码该图片 with tiff kind when bitmap decode fails", async () => {
		const file = new File([new Uint8Array([0, 1, 2, 3])], "scan.tiff", {type: ""});
		const result = await decodeImageFile(file);
		assert.equal(result.ok, false);
		assert.equal(result.kind, "tiff");
		if (!result.ok) {
			assert.equal(result.message, "无法解码该图片");
		}
	});
});
