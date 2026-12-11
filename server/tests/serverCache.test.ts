import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {ServerCache} from "../src/utils/serverCache.js";

test("restores values and their types through the SQLite cache after memory is cleared", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-cache-"));
	t.after(() => rm(directory, {recursive: true, force: true}));
	const file = join(directory, "cache.db");
	const inputs = [false, "", {items: [1, null]}, -0, 9223372036854775807n,
		new Date("2026-12-10T00:00:00.000Z"), Buffer.from([0, 128, 255])];
	const first = new ServerCache({file, memoryEntries: 1});
	try {
		for (const [index, value] of inputs.entries()) await first.set(`fixture:${index}`, value, 300);
		await first.set("fixture:blob", new Blob(["hello"], {type: "text/plain"}), 300);
		await assert.rejects(first.set("", "value", 300));
		await assert.rejects(first.set("unsupported", new Map(), 300));
		assert.equal(await (first.get("fixture:blob") as Blob).text(), "hello");
	} finally {
		first.close();
	}
	const reopened = new ServerCache({file});
	try {
		for (const [index, value] of inputs.entries()) assert.deepEqual(reopened.get(`fixture:${index}`), value);
		const blob = reopened.get("fixture:blob") as Blob;
		assert.equal(blob.type, "text/plain");
		assert.equal(await blob.text(), "hello");
		reopened.deletePrefix("fixture:");
		assert.equal(reopened.get("fixture:blob"), null);
	} finally {
		reopened.close();
	}
});

test("expires records in both layers, removes unreadable values and preserves a fresher disk record", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "node-tools-cache-"));
	t.after(() => rm(directory, {recursive: true, force: true}));
	let now = 1_000_000;
	t.mock.method(Date, "now", () => now);
	const file = join(directory, "cache.db");
	const cache = new ServerCache({file, memoryEntries: 3});
	await cache.set("evicted", "value", 5);
	await cache.set("freshened", "stale", 5);
	await cache.set("swept", "value", 5);
	await cache.set("expired", "value", 5);
	const database = new Database(file);
	try {
		database.prepare("UPDATE cache_entry SET value = 'fresh', end_time = 1060 WHERE id = 'freshened'").run();
		database.prepare("INSERT INTO cache_entry VALUES ('invalid', 'bad json', 'json', 1060)").run();
		now += 5_000;
		assert.equal(cache.get("expired"), null);
		assert.equal(cache.get("evicted"), null);
		assert.equal(cache.get("freshened"), null);
		assert.equal(cache.get("freshened"), "fresh");
		assert.equal(cache.get("invalid"), null);
		cache.sweep();
		assert.deepEqual(database.prepare("SELECT id FROM cache_entry").pluck().all(), ["freshened"]);
	} finally {
		database.close();
		cache.close();
	}
});
