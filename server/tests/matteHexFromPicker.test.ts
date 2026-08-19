import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {matteHexFromPicker} from "../../client/src/utils/cosImageConvert.ts";

describe("matteHexFromPicker", () => {
	it("keeps 6-digit hex and drops alpha", () => {
		assert.equal(matteHexFromPicker("#00ff00"), "#00ff00");
		assert.equal(matteHexFromPicker("#00ff00ff"), "#00ff00");
	});
});
