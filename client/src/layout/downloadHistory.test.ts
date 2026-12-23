import assert from "node:assert/strict";
import {it} from "node:test";
import {mergeDownloads} from "./downloadHistory.ts";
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
