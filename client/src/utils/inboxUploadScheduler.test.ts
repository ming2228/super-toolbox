import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {planInboxUploads, INBOX_CHUNK_SIZE} from "./inboxUploadPlan.ts";
import {fillInboxWorkSlots, workUnitKey} from "./inboxUploadScheduler.ts";

describe("fillInboxWorkSlots", () => {
	it("never returns more than 4 units", () => {
		const larges = Array.from({length: 8}, (_, i) => ({
			id: i + 1,
			relativePath: `${i}.bin`,
			size: INBOX_CHUNK_SIZE * 2
		}));
		const plan = planInboxUploads(larges);
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set(),
			doneChunks: new Map(),
			inFlight: new Set()
		});
		assert.equal(units.length, 4);
	});

	it("skips completed chunks on resume", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "a.bin", size: INBOX_CHUNK_SIZE * 2 + 1}
		]);
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set(),
			doneChunks: new Map([[1, new Set([0, 1])]]),
			inFlight: new Set()
		});
		assert.deepEqual(units, [{kind: "chunk", itemId: 1, index: 2}]);
		assert.equal(workUnitKey(units[0]), "chunk:1:2");
	});
});
