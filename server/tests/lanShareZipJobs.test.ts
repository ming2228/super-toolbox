import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import {
	createOrReuseZipJob,
	getZipJob,
	getZipJobFilePath,
	finalizeZipJobDownload,
	markZipJobDownloading,
	resetZipJobsForTests,
	sweepExpiredZipJobs
} from "../src/utils/lanShareZipJobs.ts";

let mediaDir: string;

beforeEach(() => {
	resetZipJobsForTests();
	mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-job-media-"));
	fs.mkdirSync(path.join(mediaDir, "sub"));
	fs.writeFileSync(path.join(mediaDir, "sub", "a.txt"), "hello");
});

afterEach(() => {
	resetZipJobsForTests();
	fs.rmSync(mediaDir, {recursive: true, force: true});
});

describe("lanShareZipJobs", () => {
	it("packs directory then deletes zip on finalize", async () => {
		const job = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		assert.ok(job.jobId);
		// wait until ready (poll up to ~5s)
		let ready = null as ReturnType<typeof getZipJob>;
		for (let i = 0; i < 50; i++) {
			ready = getZipJob(job.jobId);
			if (ready?.status === "ready" || ready?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(ready?.status, "ready");
		const {absZipPath, filename} = getZipJobFilePath(job.jobId);
		assert.ok(fs.existsSync(absZipPath));
		assert.match(filename, /\.zip$/i);
		finalizeZipJobDownload(job.jobId);
		assert.equal(fs.existsSync(absZipPath), false);
		assert.equal(getZipJob(job.jobId), null);
	});

	it("reuses pending/running/ready job for same project+path", () => {
		const a = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		const b = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub")
		});
		assert.equal(a.jobId, b.jobId);
	});

	it("sweepExpiredZipJobs removes ready jobs past ttl", async () => {
		const job = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub"),
			ttlMs: 1
		});
		for (let i = 0; i < 50; i++) {
			const s = getZipJob(job.jobId);
			if (s?.status === "ready" || s?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		const {absZipPath} = getZipJobFilePath(job.jobId);
		await new Promise((r) => setTimeout(r, 5));
		const n = sweepExpiredZipJobs(Date.now() + 1000);
		assert.ok(n >= 1);
		assert.equal(fs.existsSync(absZipPath), false);
	});

	it("sweepExpiredZipJobs skips jobs marked downloading; finalize clears", async () => {
		const job = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub"),
			ttlMs: 1
		});
		for (let i = 0; i < 50; i++) {
			const s = getZipJob(job.jobId);
			if (s?.status === "ready" || s?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(getZipJob(job.jobId)?.status, "ready");
		const {absZipPath} = getZipJobFilePath(job.jobId);
		markZipJobDownloading(job.jobId);
		const skipped = sweepExpiredZipJobs(Date.now() + 1000);
		assert.equal(skipped, 0);
		assert.ok(fs.existsSync(absZipPath));
		assert.ok(getZipJob(job.jobId));
		finalizeZipJobDownload(job.jobId);
		assert.equal(getZipJob(job.jobId), null);
		assert.equal(fs.existsSync(absZipPath), false);
		// After finalize, a new expired job can be swept normally
		const job2 = createOrReuseZipJob({
			projectRoute: "demo",
			relPath: "alias/sub",
			absDir: path.join(mediaDir, "sub"),
			ttlMs: 1
		});
		for (let i = 0; i < 50; i++) {
			const s = getZipJob(job2.jobId);
			if (s?.status === "ready" || s?.status === "error") break;
			await new Promise((r) => setTimeout(r, 100));
		}
		const n = sweepExpiredZipJobs(Date.now() + 1000);
		assert.ok(n >= 1);
		assert.equal(getZipJob(job2.jobId), null);
	});
});
