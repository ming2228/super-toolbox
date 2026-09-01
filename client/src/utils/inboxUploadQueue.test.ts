import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	INBOX_QUEUE_STATUS_LABEL,
	failUnfinishedRoundItems,
	inboxUploadButtonDisabled,
	inboxUploadButtonLabel,
	resetFailedForRetry,
	unfinishedRoundCount,
	uploadableQueueItems
} from "./inboxUploadQueue.ts";

describe("inboxUploadQueue", () => {
	it("labels pending, uploaded, and failed", () => {
		assert.equal(INBOX_QUEUE_STATUS_LABEL.pending, "未上传");
		assert.equal(INBOX_QUEUE_STATUS_LABEL.uploaded, "已上传");
		assert.equal(INBOX_QUEUE_STATUS_LABEL.failed, "上传失败");
	});

	it("keeps uploaded items out of the next upload plan", () => {
		const items = [
			{id: 1, status: "uploaded" as const},
			{id: 2, status: "pending" as const},
			{id: 3, status: "failed" as const}
		];
		assert.deepEqual(
			uploadableQueueItems(items).map((item) => item.id),
			[2, 3]
		);
	});

	it("uses 继续上传 when paused or any file failed", () => {
		const pending = [{id: 1, status: "pending" as const}];
		const mixed = [
			{id: 1, status: "uploaded" as const},
			{id: 2, status: "failed" as const}
		];
		assert.equal(inboxUploadButtonLabel("idle", pending), "开始上传");
		assert.equal(inboxUploadButtonLabel("paused", pending), "继续上传");
		assert.equal(inboxUploadButtonLabel("idle", mixed), "继续上传");
		assert.equal(inboxUploadButtonLabel("uploading", mixed), "上传中");
	});

	it("disables the button when nothing is left to upload", () => {
		const uploaded = [{id: 1, status: "uploaded" as const}];
		const pending = [{id: 1, status: "pending" as const}];
		assert.equal(inboxUploadButtonDisabled("idle", uploaded), true);
		assert.equal(inboxUploadButtonDisabled("idle", pending), false);
		assert.equal(inboxUploadButtonDisabled("uploading", pending), true);
	});

	it("counts unfinished round items without dropping the list", () => {
		const items = [
			{id: 1, status: "uploaded" as const},
			{id: 2, status: "pending" as const},
			{id: 3, status: "failed" as const}
		];
		assert.equal(unfinishedRoundCount(items, [1, 2, 3]), 2);
		assert.equal(unfinishedRoundCount(items, [1]), 0);
	});

	it("marks leftover round items as failed and resets them on retry", () => {
		const items = [
			{id: 1, status: "uploaded" as const},
			{id: 2, status: "pending" as const}
		];
		const afterFail = failUnfinishedRoundItems(items, [1, 2]);
		assert.deepEqual(
			afterFail.map((item) => item.status),
			["uploaded", "failed"]
		);
		assert.deepEqual(
			resetFailedForRetry(afterFail).map((item) => item.status),
			["uploaded", "pending"]
		);
	});
});
