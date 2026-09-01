import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	INBOX_CHUNK_SIZE,
	INBOX_ZIP_BATCH_MAX,
	chunkCountForSize,
	planInboxUploads
} from "./inboxUploadPlan.ts";

describe("planInboxUploads", () => {
	it("8MiB goes to zip; 8MiB+1 is chunked", () => {
		const plan = planInboxUploads([
			{id: 1, relativePath: "a.bin", size: INBOX_CHUNK_SIZE},
			{id: 2, relativePath: "b.bin", size: INBOX_CHUNK_SIZE + 1}
		]);
		assert.equal(plan.zips.length, 1);
		assert.deepEqual(plan.zips[0].itemIds, [1]);
		assert.equal(plan.larges.length, 1);
		assert.equal(plan.larges[0].itemId, 2);
		assert.equal(plan.larges[0].chunkCount, 2);
		assert.deepEqual(plan.order, [
			{kind: "zip", id: "z0"},
			{kind: "large", itemId: 2}
		]);
		assert.equal(chunkCountForSize(INBOX_CHUNK_SIZE + 1), 2);
		assert.equal(chunkCountForSize(INBOX_CHUNK_SIZE), 1);
	});

	it("splits zip batches at 32MiB", () => {
		const items = [
			{id: 1, relativePath: "a", size: INBOX_CHUNK_SIZE},
			{id: 2, relativePath: "b", size: INBOX_CHUNK_SIZE},
			{id: 3, relativePath: "c", size: INBOX_CHUNK_SIZE},
			{id: 4, relativePath: "d", size: INBOX_ZIP_BATCH_MAX - 3 * INBOX_CHUNK_SIZE - 100},
			{id: 5, relativePath: "e", size: 200}
		];
		const plan = planInboxUploads(items);
		assert.equal(plan.zips.length, 2);
		assert.deepEqual(plan.zips[0].itemIds, [1, 2, 3, 4]);
		assert.deepEqual(plan.zips[1].itemIds, [5]);
	});
});
