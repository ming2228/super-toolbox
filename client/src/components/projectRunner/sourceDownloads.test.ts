import assert from "node:assert/strict";
import {it} from "node:test";
import {SourceDownloads} from "./sourceDownloads.ts";

it("shares an in-flight source download and prevents repeated automatic downloads after reload", async () => {
	const downloads = new SourceDownloads();
	let calls = 0;
	const download = async () => {
		calls++;
		return {success: true, result: true, message: "success", code: 200};
	};
	const first = downloads.request("a:b:1", true, download);
	assert.equal(downloads.request("a:b:1", false, download), first);
	assert.equal(await first, "");
	assert.equal(downloads.request("a:b:1", true, download), undefined);
	assert.equal(calls, 1);
	assert.equal(await downloads.request("a:b:2", true, download), "");
	assert.equal(calls, 2);
});

it("allows explicit retry after a failed automatic download", async () => {
	const downloads = new SourceDownloads();
	const fail = async () => ({success: false, result: false, message: "Maven 超时", code: 500});
	assert.equal(await downloads.request("a:b:1", true, fail), "Maven 超时");
	assert.equal(downloads.request("a:b:1", true, fail), undefined);
	assert.equal(await downloads.request("a:b:1", false, fail), "Maven 超时");
});
