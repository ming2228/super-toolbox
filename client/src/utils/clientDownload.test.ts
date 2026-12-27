import {it} from "node:test";
import assert from "node:assert/strict";
import {clientDownload} from "./clientDownload.ts";
import type {DownloadJob} from "../../../shared/batchDownload.ts";

it("only publishes active downloads until cancellation, retaining terminal details", async t => {
	const controller = new AbortController();
	t.mock.method(globalThis, "fetch", (_url:string, options:RequestInit) => new Promise((_resolve, reject) => {
		options.signal!.addEventListener("abort", () => reject(Error("cancelled")));
	}));
	const jobs:DownloadJob[] = [];
	const urls = Array.from({length:5000}, (_, i) => "https://example.org/" + i).join("\n");
	await clientDownload(urls, 3, controller.signal, job => {
		jobs.push(job);
		if (job.status === "running") controller.abort();
	});
	assert.equal(jobs[0].files.length, 3);
	assert.ok(jobs[0].files.every(file => file.status === "running"));
	assert.equal(jobs.at(-1)?.files.length, 5000);
	assert.ok(jobs.at(-1)?.files.every(file => file.status === "cancelled"));
});
