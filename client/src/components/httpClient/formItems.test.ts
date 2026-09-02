import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {formItemsAfterBodyModeChange} from "./formItems.ts";

describe("formItemsAfterBodyModeChange", () => {
	it("clears file rows when switching to urlencoded", () => {
		const rows = [
			{id: "1", key: "file", value: "", enabled: true, kind: "file" as const},
			{id: "2", key: "note", value: "x", enabled: true, kind: "text" as const}
		];
		const next = formItemsAfterBodyModeChange("urlencoded", rows);
		assert.equal(next.every((r) => r.kind === "text"), true);
		assert.equal(next.find((r) => r.key === "file")?.value, "");
	});
});
