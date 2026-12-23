import {test} from "node:test";
import assert from "node:assert/strict";
import {newDiagramId} from "./diagram.ts";

test("generates unique numeric diagram IDs", () => {
	const ids = Array.from({length: 5000}, () => newDiagramId());
	assert.ok(ids.every(id => /^\d{35,38}$/.test(id)));
	assert.equal(new Set(ids).size, ids.length);
});
