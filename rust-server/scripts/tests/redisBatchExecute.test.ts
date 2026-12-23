import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {executeRedisBatch, forceRedisBatchWrites} from "../core/utils/redisBatch.js";

type Entry = {type: string; value: unknown; ttl: number};

function createFake(store: Map<string, Entry>) {
	return {
		async type(key: string) {
			return store.get(key)?.type ?? "none";
		},
		async ttl(key: string) {
			return store.get(key)?.ttl ?? -2;
		},
		async del(...keys: string[]) {
			let n = 0;
			for (const k of keys) {
				if (store.delete(k)) n++;
			}
			return n;
		},
		async set(key: string, value: string, keepTtl?: string) {
			const prev = store.get(key);
			const ttl = keepTtl === "KEEPTTL" && prev ? prev.ttl : -1;
			store.set(key, {type: "string", value: String(value), ttl});
			return "OK";
		},
		async expire(key: string, sec: number) {
			const e = store.get(key);
			if (e) e.ttl = sec;
			return 1;
		},
		async hset(key: string, obj: Record<string, string>) {
			store.set(key, {type: "hash", value: obj, ttl: store.get(key)?.ttl ?? -1});
			return Object.keys(obj).length;
		},
		async rpush() {
			return 0;
		},
		async sadd() {
			return 0;
		},
		async zadd() {
			return 0;
		}
	};
}

describe("executeRedisBatch", () => {
	it("overwrites same type, defers mismatch, treats missing delete as success", async () => {
		const store = new Map<string, Entry>([
			["keep", {type: "string", value: "old", ttl: 100}],
			["clash", {type: "hash", value: {a: "1"}, ttl: -1}]
		]);
		const fake = createFake(store);
		const res = await executeRedisBatch(async () => fake, {
			targets: [{connectionId: "c1", db: 0}],
			deletes: ["missing"],
			writes: [
				{key: "keep", type: "string", value: "new"},
				{key: "clash", type: "string", value: "x"},
				{key: "fresh", type: "string", value: "y"}
			]
		});
		assert.deepEqual(res.results[0].deleted, ["missing"]);
		assert.deepEqual(res.results[0].written.sort(), ["fresh", "keep"]);
		assert.equal(store.get("keep")?.value, "new");
		assert.equal(store.get("keep")?.ttl, 100);
		assert.equal(store.get("clash")?.type, "hash");
		assert.equal(res.mismatches.length, 1);
		assert.equal(res.mismatches[0].actualType, "hash");
		assert.equal(store.get("fresh")?.value, "y");

		const forced = await forceRedisBatchWrites(async () => fake, [
			{connectionId: "c1", db: 0, write: {key: "clash", type: "string", value: "x"}}
		]);
		assert.equal(forced.results[0].ok, true);
		assert.equal(store.get("clash")?.type, "string");
		assert.equal(store.get("clash")?.ttl, -1);
	});

	it("rejects empty batch", async () => {
		await assert.rejects(
			() => executeRedisBatch(async () => createFake(new Map()), {
				targets: [{connectionId: "c1", db: 0}],
				deletes: [],
				writes: []
			}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
});
