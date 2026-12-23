import {randomUUID} from "node:crypto";
import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import * as store from "../core/utils/migrateJobStore.ts";

Object.assign(globalThis, {host: {uuid: randomUUID}});

describe("migrateJobStore", () => {
	beforeEach(() => store.resetStoreForTests());

	it("creates job and truncates logs at 5000", () => {
		const job = store.createJob();
		assert.equal(job.status, "pending");
		for (let i = 0; i < 5005; i++) {
			store.appendLog(job.id, "info", `line ${i}`);
		}
		const j = store.getJob(job.id)!;
		assert.ok(j.logs.length <= 5001); // 5000 + truncation notice, or == 5000 with notice replacing
		assert.ok(j.logs.some((l) => /truncat|截断/i.test(l.message)));
	});

	it("getPublicJob supports after cursor", () => {
		const job = store.createJob();
		store.appendLog(job.id, "info", "a");
		store.appendLog(job.id, "info", "b");
		store.appendLog(job.id, "info", "c");
		const pub = store.getPublicJob(job.id, 1)!;
		assert.equal(pub.logs.length, 2);
		assert.equal(pub.logs[0].message, "b");
	});

	it("hasRunningJob tracks single runner", () => {
		const a = store.createJob();
		assert.equal(store.hasRunningJob(), true); // pending blocks
		store.markRunning(a.id);
		assert.equal(store.hasRunningJob(), true);
		store.markCompleted(a.id);
		assert.equal(store.hasRunningJob(), false);
	});

	it("tryBeginJob enforces single runner (TOCTOU-safe)", () => {
		const first = store.tryBeginJob();
		assert.ok(first);
		assert.equal(first.status, "running");
		assert.equal(store.tryBeginJob(), null);
		store.markCompleted(first.id);
		const second = store.tryBeginJob();
		assert.ok(second);
		assert.equal(second.status, "running");
		assert.notEqual(second.id, first.id);
	});

	it("requestCancel sets flag", () => {
		const job = store.createJob();
		assert.equal(store.requestCancel(job.id), true);
		assert.equal(store.isCancelRequested(job.id), true);
	});
});
