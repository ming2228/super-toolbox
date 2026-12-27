import test from "node:test";
import assert from "node:assert/strict";
import {createScanQueue} from "./redisScanQueue.ts";

test("at most three scans run and obsolete queued DBs are skipped even after a failure", async () => {
	const schedule = createScanQueue();
	const started: number[] = [];
	let active = 0;
	let peak = 0;
	let stale = false;
	const jobs = Array.from({length:9}, (_, db) => schedule(async () => {
		started.push(db);
		peak = Math.max(peak, ++active);
		await Promise.resolve();
		active--;
		if (!db) throw new Error("failed");
		return db;
	}, () => db !== 4 || !stale));
	stale = true;
	const results = await Promise.allSettled(jobs);
	assert.equal(results[0].status, "rejected");
	assert.equal(peak, 3);
	assert.deepEqual(started, [0,1,2,3,5,6,7,8]);
});
