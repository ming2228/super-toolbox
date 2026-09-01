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

	it("skips units already in inFlight", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "a.bin", size: INBOX_CHUNK_SIZE},
			{id: 2, relativePath: "b.bin", size: INBOX_CHUNK_SIZE}
		]);
		const batchId = plan.zips[0].id;
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set(),
			doneChunks: new Map(),
			inFlight: new Set([`zip:${batchId}`])
		});
		assert.equal(units.length, 0);
	});

	it("skips completed zip batches", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "a.bin", size: INBOX_CHUNK_SIZE},
			{id: 2, relativePath: "b.bin", size: INBOX_CHUNK_SIZE}
		]);
		const batchId = plan.zips[0].id;
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set([batchId]),
			doneChunks: new Map(),
			inFlight: new Set()
		});
		assert.equal(units.length, 0);
	});

	it("walks mixed order (zip, large, zip) not all zips first", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "a.bin", size: INBOX_CHUNK_SIZE},
			{id: 2, relativePath: "b.bin", size: INBOX_CHUNK_SIZE + 1},
			{id: 3, relativePath: "c.bin", size: INBOX_CHUNK_SIZE}
		]);
		assert.deepEqual(plan.order, [
			{kind: "zip", id: "z0"},
			{kind: "large", itemId: 2},
			{kind: "zip", id: "z1"}
		]);
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set(),
			doneChunks: new Map(),
			inFlight: new Set()
		});
		assert.deepEqual(units, [
			{kind: "zip", batchId: "z0"},
			{kind: "chunk", itemId: 2, index: 0},
			{kind: "zip", batchId: "z1"},
			{kind: "chunk", itemId: 2, index: 1}
		]);
	});

	it("fills multiple slots from one large file with consecutive chunk indexes", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "big.bin", size: INBOX_CHUNK_SIZE * 4}
		]);
		const units = fillInboxWorkSlots({
			plan,
			doneZips: new Set(),
			doneChunks: new Map(),
			inFlight: new Set()
		});
		assert.deepEqual(units, [
			{kind: "chunk", itemId: 1, index: 0},
			{kind: "chunk", itemId: 1, index: 1},
			{kind: "chunk", itemId: 1, index: 2},
			{kind: "chunk", itemId: 1, index: 3}
		]);
	});
});
