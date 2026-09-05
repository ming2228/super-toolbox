import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {buildCosUploadExportResults} from "./cosUploadExport.ts";

describe("buildCosUploadExportResults", () => {
	it("exports only files that have been uploaded, including failures", () => {
		const rows = buildCosUploadExportResults([
			{fileName: "a.png", status: "success", url: "https://cdn.example/a.png"},
			{fileName: "b.jpg", status: "pending"},
			{fileName: "c.gif", status: "error"},
			{fileName: "d.mp4", status: "uploading"}
		]);
		assert.deepEqual(rows, [
			{fileName: "a.png", uploadSuccess: true, url: "https://cdn.example/a.png"},
			{fileName: "c.gif", uploadSuccess: false, url: ""}
		]);
	});

	it("keeps the original file name and uses an empty url when missing", () => {
		const rows = buildCosUploadExportResults([
			{fileName: "原名.webp", status: "error", url: undefined},
			{fileName: "ok.bin", status: "success"}
		]);
		assert.deepEqual(rows, [
			{fileName: "原名.webp", uploadSuccess: false, url: ""},
			{fileName: "ok.bin", uploadSuccess: true, url: ""}
		]);
	});

	it("returns an empty array when nothing has been uploaded", () => {
		assert.deepEqual(
			buildCosUploadExportResults([
				{fileName: "wait.png", status: "pending"},
				{fileName: "busy.png", status: "uploading"}
			]),
			[]
		);
	});
});
