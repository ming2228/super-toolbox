import assert from "node:assert/strict";
import {it} from "node:test";
import {DownloadHistory, mergeDownloads} from "./downloadHistory.ts";
import type {DownloadRecord} from "../http/appDownloads.ts";

function record(id: number): DownloadRecord {
	return {id, kind: "download", createdAt: id, name: String(id), path: "/" + id, size: 10};
}

it("deduplicates immediate and polled completions without dropping earlier background files", () => {
	const immediate = mergeDownloads([record(1)], [record(3)]);
	const poll = mergeDownloads(immediate.merged, [record(3), record(2), record(2)]);
	assert.deepEqual(poll.fresh, [record(2)]);
	assert.deepEqual(poll.merged, [record(3), record(2), record(1)]);
	assert.deepEqual(mergeDownloads(poll.merged, [record(2)]).fresh, []);
});

it("keeps a batch together and does not duplicate files when the first snapshot arrives late", () => {
	const poll = mergeDownloads([record(4)], [record(3), record(2)]);
	assert.deepEqual(poll.fresh, [record(3), record(2)]);
	assert.deepEqual(poll.merged, [record(4), record(3), record(2)]);
});

it("uses independent poll and history cursors and only notifies for new completions", () => {
	const history = new DownloadHistory();
	assert.deepEqual(history.receive([record(9)]), [record(9)]);
	const page = (ids: number[], cursor: number, hasMore = true) =>
		({directory: "/", records: ids.map(record), cursor, hasMore});
	assert.deepEqual(history.applyPage(page([5, 4], 5)), []);
	assert.equal(history.before, 4);
	assert.equal(history.cursor, 5);
	assert.deepEqual(history.applyPage(page([7, 6], 7)), [record(7), record(6)]);
	assert.deepEqual(history.applyPage(page([3, 2], 10), true), []);
	assert.equal(history.before, 2);
	assert.equal(history.cursor, 7);
	assert.deepEqual(history.applyPage(page([9, 8], 9, false)), [record(8)]);
	assert.equal(history.before, 2);
	assert.deepEqual(history.applyPage(page([1], 11, false), true), []);
	assert.equal(history.before, undefined);
	assert.equal(history.cursor, 9);
	assert.deepEqual(history.records.map(r => r.id), [9, 8, 7, 6, 5, 4, 3, 2, 1]);
});

it("ignores late pre-clear completions and retains downloads racing the clear response", () => {
	const history = new DownloadHistory();
	history.receive([record(4), record(2)]);
	const next = history.afterClear(3);
	history.receive([record(1)]);
	assert.deepEqual(next.receive([record(3)]), []);
	assert.equal(next.cursor, 3);
	assert.deepEqual(next.applyPage({directory: "/", records: [record(5), record(4)], cursor: 5, hasMore: false}), [record(5)]);
	assert.deepEqual(next.records, [record(5), record(4)]);
});
